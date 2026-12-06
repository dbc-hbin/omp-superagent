// From host-owner/: cargo test --release --offline --locked --bin omp-host-owner -- \
//   transport::packet_benchmark::compare_measured_encoding --ignored --nocapture
use std::{hint::black_box, time::Instant};

use serde_json::json;

use super::{Packet, wire};

async fn sample(
    packet: &Packet,
    prefix: Option<&Packet>,
    version: u8,
    jsonl_bytes: Option<usize>,
    iterations: usize,
) -> f64 {
    let mut encoder = wire::Encoder::default();
    let mut output = Vec::with_capacity(wire::MAX_FRAME_BYTES * 2);
    if let Some(prefix) = prefix {
        encoder
            .write_frame(&mut output, &prefix.frame, version, Some(prefix.bytes()))
            .await
            .unwrap();
    }

    let start = Instant::now();
    for _ in 0..iterations {
        output.clear();
        encoder
            .write_frame(
                &mut output,
                black_box(packet.frame.as_ref()),
                version,
                jsonl_bytes,
            )
            .await
            .unwrap();
        black_box(output.as_slice());
    }
    start.elapsed().as_secs_f64() * 1e9 / iterations as f64
}

#[tokio::test]
#[ignore = "synthetic release microbenchmark"]
async fn compare_measured_encoding() {
    let limit = wire::MAX_FRAME_BYTES;
    let seen = "a".repeat(limit / 2);
    let prefix = Packet::new(json!({"type":"message_end", "message":seen})).unwrap();
    for (name, frame, prefix, version, iterations) in [
        (
            "small-v1",
            json!({"type":"notice", "data":"line\nwith é"}),
            None,
            1,
            100_000,
        ),
        (
            "near-limit-v1",
            json!({"type":"response", "data":"x".repeat(limit - 128)}),
            None,
            1,
            160,
        ),
        (
            "chunked-v2",
            json!({"type":"response", "data":"x".repeat(limit)}),
            None,
            2,
            40,
        ),
        (
            "terminal-v1",
            json!({"type":"agent_end", "willContinue":true,
                "messages":[seen, "b".repeat(limit * 3 / 4)]}),
            Some(&prefix),
            1,
            160,
        ),
    ] {
        // Packet construction already happens before the writer in both paths.
        let packet = Packet::new(frame).unwrap();
        let size = Some(packet.bytes());
        let mut unmeasured = [0.0_f64; 7];
        let mut measured = [0.0_f64; 7];
        for mode in [None, size] {
            sample(&packet, prefix, version, mode, 8).await;
        }
        for index in 0..unmeasured.len() {
            let pair = if index % 2 == 0 {
                [(None, &mut unmeasured), (size, &mut measured)]
            } else {
                [(size, &mut measured), (None, &mut unmeasured)]
            };
            for (mode, results) in pair {
                results[index] = sample(&packet, prefix, version, mode, iterations).await;
            }
        }
        unmeasured.sort_by(f64::total_cmp);
        measured.sort_by(f64::total_cmp);
        println!(
            "{name:15} {:>8} JSONL bytes: {:>10.1} -> {:>10.1} ns/frame ({:.2}x)",
            packet.bytes(), unmeasured[3], measured[3], unmeasured[3] / measured[3],
        );
    }
}
