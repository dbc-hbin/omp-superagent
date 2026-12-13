use anyhow::{Context as _, Result, ensure};
use songbird::{
    Config, ConnectionInfo, CoreEvent, Driver, Event, EventContext, EventHandler,
    driver::{Channels, DecodeConfig, DecodeMode, SampleRate},
    id::{ChannelId, GuildId, UserId},
    input::{RawAdapter, core::io::MediaSource},
};
use std::{
    collections::VecDeque,
    io::{self, Read, Seek, SeekFrom},
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::mpsc;

use super::policy::{Id, Route};

pub(super) struct Join {
    pub(super) endpoint: String,
    pub(super) session_id: String,
    pub(super) token: String,
}

pub(super) struct Link {
    driver: Driver,
    received: mpsc::Receiver<Option<Vec<i16>>>,
    playback: Option<Playback>,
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
            let playback = Playback::default();
            self.driver.play_input(RawAdapter::new(playback.clone(), 24_000, 1).into());
            playback
        });
        playback.push(pcm)
    }

    fn stop_playback(&mut self) {
        if let Some(playback) = self.playback.take() { playback.close(); }
        self.driver.stop();
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.stop_playback();
        self.driver.leave();
    }
}

#[derive(Clone, Default)]
struct Playback(Arc<(Mutex<Buffer>, Condvar)>);

#[derive(Default)]
struct Buffer {
    bytes: VecDeque<u8>,
    closed: bool,
}

impl Playback {
    fn push(&self, pcm: &[u8]) -> Result<()> {
        let (buffer, ready) = &*self.0;
        let mut buffer = buffer.lock().unwrap();
        ensure!(pcm.len() * 2 <= (24_000 * 4 * 20usize).saturating_sub(buffer.bytes.len()),
            "Discord voice playback exceeded its 20-second buffer");
        buffer.bytes.extend(pcm.chunks_exact(2).flat_map(|sample|
            (f32::from(i16::from_le_bytes([sample[0], sample[1]])) / 32768.0).to_le_bytes()));
        ready.notify_one();
        Ok(())
    }

    fn close(&self) {
        let (buffer, ready) = &*self.0;
        let mut buffer = buffer.lock().unwrap();
        buffer.bytes.clear();
        buffer.closed = true;
        ready.notify_all();
    }
}

impl Read for Playback {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if output.is_empty() { return Ok(0); }
        let (buffer, ready) = &*self.0;
        let mut buffer = buffer.lock().unwrap();
        while buffer.bytes.is_empty() && !buffer.closed {
            buffer = ready.wait(buffer).unwrap();
        }
        let count = output.len().min(buffer.bytes.len()).min(480 * 4);
        for byte in &mut output[..count] { *byte = buffer.bytes.pop_front().unwrap(); }
        Ok(count)
    }
}

impl Seek for Playback {
    fn seek(&mut self, _: SeekFrom) -> io::Result<u64> { Err(io::ErrorKind::Unsupported.into()) }
}

impl MediaSource for Playback {
    fn is_seekable(&self) -> bool { false }
    fn byte_len(&self) -> Option<u64> { None }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sdk_raw_audio_has_native_format_and_close_releases_the_reader() {
        let playback = Playback::default();
        playback.push(&[0, 128, 0, 0, 255, 127]).unwrap();
        let mut stream = RawAdapter::new(playback.clone(), 24_000, 1);
        let mut header = [0u8; 16];
        stream.read_exact(&mut header).unwrap();
        assert_eq!(&header[..8], b"SbirdRaw");
        assert_eq!(u32::from_le_bytes(header[8..12].try_into().unwrap()), 24_000);
        assert_eq!(u32::from_le_bytes(header[12..].try_into().unwrap()), 1);
        let mut samples = [0u8; 12];
        stream.read_exact(&mut samples).unwrap();
        assert_eq!(f32::from_le_bytes(samples[..4].try_into().unwrap()), -1.0);
        assert_eq!(f32::from_le_bytes(samples[4..8].try_into().unwrap()), 0.0);
        let reader = std::thread::spawn(move || stream.read(&mut [0; 4]).unwrap());
        playback.close();
        assert_eq!(reader.join().unwrap(), 0);
    }
}
