// Scan the contents of one JSON string, without decoding or allocating it.
// The caller supplies at most 16 MiB. Return the consumed length including the
// closing quote, or zero for invalid/incomplete input. Bit 31 preserves \u escapes.
export fn omp_topic_string(bytes: [*]const u8, len: u32) u32 {
    const V = @Vector(16, u8);
    var at: u32 = 0;
    var keep: u32 = 0;
    var block: u32 = 0;
    while (block < len) : (block += 16) {
        var mask: u16 = if (len - block >= 16) mask: {
            const v: V = bytes[block..][0..16].*;
            const quotes: u16 = @bitCast(v == @as(V, @splat('"')));
            const escapes: u16 = @bitCast(v == @as(V, @splat('\\')));
            const controls: u16 = @bitCast(v < @as(V, @splat(32)));
            break :mask quotes | escapes | controls;
        } else (@as(u16, 1) << @intCast(len - block)) - 1;
        while (mask != 0) {
            const pos = block + @as(u32, @ctz(mask));
            mask &= mask - 1;
            if (pos < at) continue;
            switch (bytes[pos]) {
                '"' => return keep | (pos + 1),
                '\\' => {
                    if (pos + 1 >= len) return 0;
                    switch (bytes[pos + 1]) {
                        '"', '\\', '/', 'b', 'f', 'n', 'r', 't' => at = pos + 2,
                        'u' => {
                            if (pos + 6 > len) return 0;
                            for (bytes[pos + 2 .. pos + 6]) |b| switch (b) {
                                '0'...'9', 'a'...'f', 'A'...'F' => {},
                                else => return 0,
                            };
                            at = pos + 6;
                            keep = 1 << 31;
                        },
                        else => return 0,
                    }
                },
                0...31 => return 0,
                else => {},
            }
        }
    }
    return 0;
}
