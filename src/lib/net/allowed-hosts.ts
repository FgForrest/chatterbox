/** Hosts an outgoing request may reach, as listed by the operator. */
export interface AllowedHosts {
    /** The word `public`: any address on the public internet. */
    publicInternet: boolean;
    hosts: readonly AllowedHost[];
}

interface AllowedHost {
    hostname: string;
    /** `*.example.com`: every subdomain, not `example.com` itself. */
    subdomains: boolean;
    /** `null` allows every port. */
    port: string | null;
}

const ENTRY = /^(\*\.)?(\[[0-9a-f:.]+\]|[\p{L}\p{N}_.-]+)(?::(\d{1,5}))?$/iu;
const DEFAULT_PORTS: Readonly<Record<string, string>> = {
    "http:": "80",
    "https:": "443",
};

function withoutTrailingDot(hostname: string): string {
    return hostname.replace(/\.$/, "");
}

function notAHost(entry: string): Error {
    return new Error(
        `"${entry}" is not a host. Use a host with an optional port (api.openai.com, localhost:11434), *.example.com, or the word public`,
    );
}

function parseEntry(entry: string): AllowedHost {
    const [, wildcard, host, port] = ENTRY.exec(entry) ?? [];
    const authority = `http://${host}`;
    if (
        !host ||
        !URL.canParse(authority) ||
        (port && !URL.canParse(`${authority}:${port}`))
    ) {
        throw notAHost(entry);
    }
    return {
        hostname: withoutTrailingDot(new URL(authority).hostname),
        subdomains: Boolean(wildcard),
        port: port ? String(Number(port)) : null,
    };
}

/**
 * Parse a comma-separated list of hosts. A blank value is no list at all
 * (`undefined`); an entry that is not a host throws.
 */
export function parseAllowedHosts(
    value: string | undefined,
): AllowedHosts | undefined {
    if (!value?.trim()) return undefined;
    const entries = value
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
    if (entries.length === 0) throw notAHost(value);
    const named = entries.filter((entry) => entry.toLowerCase() !== "public");
    return {
        publicInternet: named.length < entries.length,
        hosts: named.map(parseEntry),
    };
}

/** Whether the operator named this URL's host, whatever address it has. */
export function isNamedHost(allowed: AllowedHosts, url: URL): boolean {
    const hostname = withoutTrailingDot(url.hostname);
    const port = url.port || DEFAULT_PORTS[url.protocol];
    return allowed.hosts.some(
        (host) =>
            (host.port === null || host.port === port) &&
            (host.subdomains
                ? hostname.endsWith(`.${host.hostname}`)
                : hostname === host.hostname),
    );
}
