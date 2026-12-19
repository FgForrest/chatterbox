import { redirect } from "next/navigation";
import { getExtracted, getLocale } from "next-intl/server";
import { AuthChrome } from "@/components/auth/auth-chrome";
import { RegisterForm } from "@/components/auth/register-form";
import { emailVerificationRequired } from "@/lib/auth";
import { redirectIfAuthenticated } from "@/lib/auth-server";
import { deploymentProductName } from "@/lib/deployment-brand";
import { env } from "@/lib/env";
import { isSsoEnabled } from "@/lib/sso/config";

export default async function RegisterPage() {
    const [i18n, locale] = await Promise.all([getExtracted(), getLocale()]);
    const name = deploymentProductName(locale);
    await redirectIfAuthenticated();

    // Per product decision: when registration is disabled, redirect to
    // /login rather than rendering a "registration disabled" panel. The
    // dangling deep-link is the only meaningful entry point, and a
    // redirect is a less confusing landing than a dead-end card.
    if (env.DISABLE_REGISTRATION || isSsoEnabled()) {
        redirect("/login");
    }

    return (
        <AuthChrome
            title={i18n("Create your account")}
            subtitle={i18n(
                "The first account on a new {name} instance becomes the admin.",
                { name },
            )}
        >
            <RegisterForm
                requireEmailVerification={emailVerificationRequired}
            />
        </AuthChrome>
    );
}
