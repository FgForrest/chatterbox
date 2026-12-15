/**
 * A fixed object in the segmented format, version 1, in `segmented-v1.bin` (131,253 bytes).
 *
 * Made once by a standalone script that follows design chapter 4 with `node:crypto` only and
 * shares no code with `src/lib/encryption/segmented.ts`: a test key of bytes 0x00..0x1f, file ID
 * 0xa0..0xaf, wrap IV 0xc0..0xcb, data key `0xe0 ^ i`, and a plaintext of 2 × 65,536 + 37 bytes
 * where byte `i` is `(i * 7 + 3) & 0xff`, sealed as two full segments and a 37-byte final one.
 * A reader that decodes it keeps objects written by earlier builds readable.
 */
export const SEGMENTED_V1_VECTOR = {
    file: "segmented-v1.bin",
    masterKey:
        "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
    header: "89434258530d0a1a0110000062c4cfe417758359a0a1a2a3a4a5a6a7a8a9aaabacadaeafc0c1c2c3c4c5c6c7c8c9cacbe0a9c584939d70b970301749de4106b9bc8211ccc817e94dd23ab1f1cb80814992eaaabd72fafddcebdce6e9935dbaf0",
    objectSha256:
        "4cd6ef188e70a3f227b3b407464c5930e92f3f3e36088e6e040e3d09562ffb5d",
    plaintextSize: 131_109,
    plaintextSha256:
        "28478154abecfb64787df4378e512560127bd2ee8a905f7ec2221e3d59f46d28",
    ranges: [
        { start: 0, end: 15, hex: "030a11181f262d343b424950575e656c" },
        { start: 65_530, end: 65_545, hex: "d9e0e7eef5fc030a11181f262d343b42" },
        {
            start: 131_060,
            end: 131_108,
            hex: "afb6bdc4cbd2d9e0e7eef5fc030a11181f262d343b424950575e656c737a81888f969da4abb2b9c0c7ced5dce3eaf1f8ff",
        },
    ],
    suffix: { length: 10, hex: "c0c7ced5dce3eaf1f8ff" },
} as const;
