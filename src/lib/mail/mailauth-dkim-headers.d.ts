declare module "mailauth/lib/parse-dkim-headers" {
    interface DkimTags {
        b?: { value: string };
        d?: { value: string };
        h?: { value: string };
        l?: { value: number | string };
        s?: { value: string };
    }

    export default function parseDkimHeaders(header: string | Buffer): {
        parsed: DkimTags;
    };
}
