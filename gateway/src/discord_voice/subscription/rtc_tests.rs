use std::sync::Mutex;

use opus2::{Application, Channels, Encoder};
use webrtc::{
    ice::network_type::NetworkType, media::Sample,
    peer_connection::sdp::session_description::RTCSessionDescription,
};

use super::{
    audio::{FRAME_DURATION, FRAME_SAMPLES, PCM_RATE},
    *,
};

pub(super) fn loopback_settings() -> SettingEngine {
    let mut settings = SettingEngine::default();
    settings.set_include_loopback_candidate(true);
    settings.set_ip_filter(Box::new(|ip| ip.is_loopback()));
    settings.set_network_types(vec![NetworkType::Udp4]);
    settings
}

pub(in super::super) struct AnswerPeer {
    peer: RTCPeerConnection,
    link: MediaLink,
    local: LocalAudio,
    encoder: Mutex<Encoder>,
}

impl AnswerPeer {
    pub(in super::super) async fn answer(sdp: String) -> Result<(Self, String)> {
        let encoder = Mutex::new(Encoder::new(PCM_RATE, Channels::Mono, Application::Voip)?);
        let peer = connection(loopback_settings()).await?;
        let link = MediaLink::register(&peer);
        let prepare = async {
            let local = LocalAudio::add_to(&peer).await?;
            peer.set_remote_description(RTCSessionDescription::offer(sdp)?)
                .await?;
            let offer = peer.create_answer(None).await?;
            let mut gathered = peer.gathering_complete_promise().await;
            peer.set_local_description(offer).await?;
            gathered.recv().await;
            let answer = peer
                .local_description()
                .await
                .context("Loopback peer did not produce a local answer")?
                .sdp;
            Ok::<_, anyhow::Error>((local, answer))
        };
        match prepare.await {
            Ok((local, answer)) => Ok((
                Self {
                    peer,
                    link,
                    local,
                    encoder,
                },
                answer,
            )),
            Err(error) => {
                peer.close().await?;
                Err(error)
            }
        }
    }

    pub(in super::super) async fn wait_connected(&self) -> Result<()> {
        self.link.wait_connected(&self.peer).await
    }

    pub(in super::super) async fn send_tone(&self) -> Result<()> {
        self.wait_connected().await?;
        let tone: [i16; FRAME_SAMPLES] = std::array::from_fn(|i| square_wave(i, 12));
        let mut encoded = [0; 1275];
        let count = self
            .encoder
            .lock()
            .map_err(|_| anyhow!("Loopback encoder lock failed"))?
            .encode(&tone, &mut encoded)?;
        self.send_audio_packet(encoded[..count].to_vec()).await
    }

    async fn send_audio_packet(&self, payload: Vec<u8>) -> Result<()> {
        self.local
            .track
            .write_sample(&Sample {
                data: payload.into(),
                duration: FRAME_DURATION,
                ..Default::default()
            })
            .await?;
        Ok(())
    }

    pub(in super::super) async fn close(self) -> Result<()> {
        self.peer.close().await?;
        Ok(())
    }
}

fn square_wave(index: usize, half_period: usize) -> i16 {
    if index % (half_period * 2) < half_period {
        9_000
    } else {
        -9_000
    }
}
