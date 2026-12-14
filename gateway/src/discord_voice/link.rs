use anyhow::{Context as _, Result, ensure};
use futures_util::FutureExt;
use songbird::{
    Config, ConnectionInfo, CoreEvent, Driver, Event, EventContext, EventHandler,
    driver::{Channels, DecodeConfig, DecodeMode, SampleRate},
    id::{ChannelId, GuildId, UserId},
    input::{AsyncAdapterStream, AsyncReadOnlySource, RawAdapter},
};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{io::{AsyncWriteExt, DuplexStream, duplex}, sync::mpsc};

use super::policy::{Id, Route};

const PLAYBACK_BYTES: usize = 24_000 * 4 * 20;
const FRAME_BYTES: usize = 480 * 4;

pub(super) struct Join {
    pub(super) endpoint: String,
    pub(super) session_id: String,
    pub(super) token: String,
}

pub(super) struct Link {
    driver: Driver,
    received: mpsc::Receiver<Option<Vec<i16>>>,
    playback: Option<DuplexStream>,
    last_speech: Option<Instant>,
}

#[derive(Clone)]
struct Receiver {
    owner: Id,
    ssrc: Arc<Mutex<Option<u32>>>,
    output: mpsc::Sender<Option<Vec<i16>>>,
}

#[async_trait::async_trait]
impl EventHandler for Receiver {
    async fn act(&self, event: &EventContext<'_>) -> Option<Event> {
        match event {
            EventContext::SpeakingStateUpdate(speaking) => {
                let mut ssrc = self.ssrc.lock().unwrap();
                if speaking.user_id.is_some_and(|user| user.0 == self.owner.get()) {
                    *ssrc = Some(speaking.ssrc);
                } else if *ssrc == Some(speaking.ssrc) {
                    *ssrc = None;
                }
            }
            EventContext::VoiceTick(tick) => {
                let ssrc = *self.ssrc.lock().unwrap();
                if let Some(pcm) = ssrc.and_then(|ssrc| tick.speaking.get(&ssrc))
                    .and_then(|data| data.decoded_voice.as_ref())
                {
                    // Audio is real time: discard overflow instead of retaining
                    // speech after the consumer has fallen behind.
                    let _ = self.output.try_send(Some(pcm.clone()));
                }
            }
            EventContext::ClientDisconnect(disconnect) if disconnect.user_id.0 == self.owner.get() => {
                *self.ssrc.lock().unwrap() = None;
                let _ = self.output.send(None).await;
            }
            EventContext::DriverDisconnect(_) => { let _ = self.output.send(None).await; }
            _ => {}
        }
        None
    }
}

impl Link {
    pub(super) async fn open(route: Route, channel: Id, join: Join) -> Result<Self> {
        let config = Config::default().decode_mode(DecodeMode::Decode(DecodeConfig::new(
            Channels::Mono, SampleRate::Hz24000,
        )));
        let mut driver = Driver::new(config);
        let (output, received) = mpsc::channel(32);
        let receiver = Receiver { owner: route.owner, ssrc: Arc::new(Mutex::new(None)), output };
        for event in [CoreEvent::SpeakingStateUpdate, CoreEvent::VoiceTick,
            CoreEvent::ClientDisconnect, CoreEvent::DriverDisconnect]
        {
            driver.add_global_event(event.into(), receiver.clone());
        }
        driver.connect(ConnectionInfo {
            channel_id: ChannelId(channel.get().try_into()?), guild_id: GuildId(route.guild.get().try_into()?),
            user_id: UserId(route.account.get().try_into()?), endpoint: join.endpoint,
            session_id: join.session_id, token: join.token,
        }).await.context("Discord voice SDK could not connect")?;
        Ok(Self { driver, received, playback: None, last_speech: None })
    }

    pub(super) async fn recv(&mut self) -> Result<Vec<u8>> {
        let samples = self.received.recv().await.flatten()
            .context("Discord voice SDK disconnected")?;
        let now = Instant::now();
        if self.last_speech.is_none_or(|last| now.duration_since(last) >= Duration::from_millis(100)) {
            self.stop_playback();
        }
        self.last_speech = Some(now);
        Ok(samples.iter().flat_map(|sample| sample.to_le_bytes()).collect())
    }

    pub(super) fn play(&mut self, pcm: &[u8]) -> Result<()> {
        ensure!(pcm.len().is_multiple_of(2), "Voice provider returned incomplete PCM samples");
        if pcm.is_empty() { return Ok(()); }
        let playback = self.playback.get_or_insert_with(|| {
            let (writer, input) = playback_source();
            self.driver.play_input(input.into());
            writer
        });
        write_pcm(playback, pcm)
    }

    fn stop_playback(&mut self) {
        self.playback = None;
        self.driver.stop();
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.stop_playback();
        self.driver.leave();
    }
}

fn playback_source() -> (DuplexStream, RawAdapter<AsyncAdapterStream>) {
    let (writer, reader) = duplex(PLAYBACK_BYTES - FRAME_BYTES);
    let source = AsyncAdapterStream::new(Box::new(AsyncReadOnlySource::new(reader)), FRAME_BYTES);
    (writer, RawAdapter::new(source, 24_000, 1))
}

fn write_pcm(writer: &mut DuplexStream, pcm: &[u8]) -> Result<()> {
    ensure!(pcm.len() <= PLAYBACK_BYTES / 2, "Discord voice playback exceeded its 20-second buffer");
    let samples: Vec<_> = pcm.chunks_exact(2).flat_map(|sample|
        (f32::from(i16::from_le_bytes([sample[0], sample[1]])) / 32768.0).to_le_bytes()).collect();
    // A full real-time buffer ends the call; never stall owner interruption behind playback.
    writer.write_all(&samples).now_or_never()
        .context("Discord voice playback exceeded its 20-second buffer")?
        .context("Discord voice playback ended")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[tokio::test]
    async fn sdk_raw_audio_has_native_format_and_close_releases_the_reader() {
        let (mut writer, mut stream) = playback_source();
        write_pcm(&mut writer, &[0, 128, 0, 0, 255, 127]).unwrap();
        let (read, started) = tokio::sync::oneshot::channel();
        let reader = tokio::task::spawn_blocking(move || {
            let mut header = [0u8; 16];
            stream.read_exact(&mut header).unwrap();
            assert_eq!(&header[..8], b"SbirdRaw");
            assert_eq!(u32::from_le_bytes(header[8..12].try_into().unwrap()), 24_000);
            assert_eq!(u32::from_le_bytes(header[12..].try_into().unwrap()), 1);
            let mut samples = [0u8; 12];
            stream.read_exact(&mut samples).unwrap();
            assert_eq!(f32::from_le_bytes(samples[..4].try_into().unwrap()), -1.0);
            assert_eq!(f32::from_le_bytes(samples[4..8].try_into().unwrap()), 0.0);
            read.send(()).unwrap();
            stream.read(&mut [0; 4]).unwrap()
        });
        started.await.unwrap();
        drop(writer);
        assert_eq!(reader.await.unwrap(), 0);
    }

    #[tokio::test]
    async fn full_playback_fails_without_waiting_and_remains_bounded() {
        let (mut writer, mut stream) = playback_source();
        writer.write_all(&vec![0; PLAYBACK_BYTES - FRAME_BYTES]).await.unwrap();
        assert!(write_pcm(&mut writer, &vec![0; PLAYBACK_BYTES / 2]).is_err());
        drop(writer);
        let bytes = tokio::task::spawn_blocking(move || {
            let mut bytes = Vec::new();
            stream.read_to_end(&mut bytes).unwrap();
            bytes.len()
        }).await.unwrap();
        assert!(bytes <= PLAYBACK_BYTES + 16);
    }
}
