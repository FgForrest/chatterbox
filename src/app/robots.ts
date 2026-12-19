import type { MetadataRoute } from "next";

/** An instance is private: nothing on it is for search engines. */
export default function robots(): MetadataRoute.Robots {
    return { rules: [{ userAgent: "*", disallow: "/" }] };
}
