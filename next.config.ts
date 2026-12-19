import { createMDX } from "fumadocs-mdx/next";
import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const nextConfig: NextConfig = {
    output: "standalone",
    poweredByHeader: false,
    async headers() {
        return [
            {
                source: "/:path*",
                headers: [
                    { key: "X-Content-Type-Options", value: "nosniff" },
                    { key: "X-Frame-Options", value: "SAMEORIGIN" },
                    {
                        key: "Referrer-Policy",
                        value: "strict-origin-when-cross-origin",
                    },
                ],
            },
        ];
    },
    // No proxyClientMaxBodySize: the proxy buffers every body it sees, so
    // the upload route is kept out of its matcher (see src/proxy.ts) and
    // everything else fits in the 10 MB default.
    // An automation that calls the API with a trailing slash would get a redirect
    // it may not follow.
    skipTrailingSlashRedirect: true,
    // People became the Almanac (people and things): old links and
    // bookmarks land on the new pages. Entity pages are Things now.
    async redirects() {
        return [
            {
                source: "/people/entities/:id",
                destination: "/almanac/things/:id",
                permanent: true,
            },
            {
                source: "/people/:path*",
                destination: "/almanac/:path*",
                permanent: true,
            },
        ];
    },
    images: {
        loader: "custom",
        loaderFile: "./loader.ts",
        remotePatterns: [],
    },
    // @huggingface/transformers' Node build loads `onnxruntime-node` and
    // `sharp`. Browser transcription uses its web
    // build (`onnxruntime-web`) inside a Web Worker, so stub those native
    // deps in case a bundler resolves the Node build, for both Next 16's
    // Turbopack build path and the webpack fallback.
    turbopack: {
        resolveAlias: {
            "onnxruntime-node": "./src/lib/transcription/empty-module.ts",
            sharp: "./src/lib/transcription/empty-module.ts",
        },
    },
    webpack: (config) => {
        config.resolve = config.resolve ?? {};
        config.resolve.alias = {
            ...config.resolve.alias,
            "onnxruntime-node": false,
            sharp: false,
        };
        return config;
    },
};

const withMDX = createMDX({ outDir: "src/.source" });
const withNextIntl = createNextIntlPlugin({
    experimental: {
        extract: true,
        messages: {
            path: "./messages",
            format: "json",
            locales: ["en", "cs-CZ"],
            sourceLocale: "en",
        },
        srcPath: "./src",
    },
});

export default withNextIntl(withMDX(nextConfig));
