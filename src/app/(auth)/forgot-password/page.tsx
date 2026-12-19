import { redirect } from "next/navigation";
import { AuthChrome } from "@/components/auth/auth-chrome";
import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";
import { redirectIfAuthenticated } from "@/lib/auth-server";
import { isSmtpConfigured } from "@/lib/smtp";
import { isSsoEnabled } from "@/lib/sso/config";

export default async function ForgotPasswordPage() {
    await redirectIfAuthenticated();
    // The identity provider owns passwords under single sign-on.
    if (isSsoEnabled()) redirect("/login");

    const smtp = isSmtpConfigured();

    const title = "Reset password";
    const subtitle = smtp
        ? "We'll email you a link to set a new password."
        : "Password reset requires SMTP to be configured.";

    return (
        <AuthChrome title={title} subtitle={subtitle}>
            <ForgotPasswordForm smtpConfigured={smtp} />
        </AuthChrome>
    );
}
