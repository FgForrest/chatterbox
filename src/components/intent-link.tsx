"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import type { ComponentProps } from "react";

type IntentLinkProps = Omit<
    ComponentProps<typeof Link>,
    "href" | "prefetch"
> & {
    href: string;
};

/**
 * A link that loads its page ahead when a person points at it, touches it or focuses it. Use it for
 * links that stay on screen while the page refreshes: Next loads every visible default link again
 * after each refresh.
 */
export function IntentLink({
    href,
    onPointerEnter,
    onFocus,
    ...props
}: IntentLinkProps) {
    const router = useRouter();
    return (
        <Link
            {...props}
            href={href}
            prefetch={false}
            onPointerEnter={(event) => {
                onPointerEnter?.(event);
                router.prefetch(href);
            }}
            onFocus={(event) => {
                onFocus?.(event);
                router.prefetch(href);
            }}
        />
    );
}
