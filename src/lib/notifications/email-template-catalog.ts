import { getExtracted } from "next-intl/server";

/** Keeps server-rendered email copy in next-intl's extracted catalogs. */
export async function extractEmailTemplateMessages(): Promise<void> {
    const i18n = await getExtracted();
    i18n("{name}. Your recordings, your transcripts.", { name: "" });
    i18n("Confirm the email change on your {name} account.", { name: "" });
    i18n("Confirm email change.");
    i18n(
        "A change request was made to update the email on your {name} account to {newEmail}. Click below to confirm. The link expires in {hours, plural, one {# hour} other {# hours}}.",
        { name: "", newEmail: "", hours: 1 },
    );
    i18n("Confirm new email");
    i18n(
        "If you did not request this change, ignore this message and consider rotating your password.",
    );
    i18n("Your {name} data export is ready to download.", { name: "" });
    i18n("Download export");
    i18n("Your export is ready");
    i18n(
        "Your backup of published Organization content is ready. Sign in as a current curator to download it.",
    );
    i18n(
        "We finished building your full data archive: every recording's audio, transcript, and AI summary, zipped up and ready to download.",
    );
    i18n("The download link stays active for 7 days.");
    i18n(
        "{count, plural, one {New recording synced} other {# new recordings synced}}",
        { count: 1 },
    );
    i18n("Manage notifications");
    i18n(
        "Your Plaud device synced the following {count, plural, one {recording} other {recordings}}:",
        { count: 1 },
    );
    i18n("+{count} more", { count: "1" });
    i18n(
        "Your Plaud device synced {count, plural, one {a new recording} other {# new recordings}} to your dashboard.",
        { count: 1 },
    );
    i18n("View recordings");
    i18n("If the button doesn't work, paste this URL into your browser:");
    i18n("Reset your {name} password", { name: "" });
    i18n("Reset your password");
    i18n(
        "We received a request to reset the password for your {name} account. Click the button below to choose a new password. This link expires in 1 hour.",
        { name: "" },
    );
    i18n(
        "If you didn't request a password reset, you can safely ignore this email -- your password will not change.",
    );
    i18n("Test email from {name} - Email notifications are working", {
        name: "",
    });
    i18n("Test email");
    i18n(
        "Your email notifications are configured correctly. You'll receive an email when new recordings are synced from your Plaud device.",
    );
    i18n("Open dashboard");
    i18n(
        "Confirm your email address to finish setting up your {name} account.",
        { name: "" },
    );
    i18n("Confirm your email.");
    i18n(
        "Click the button below to confirm this is your email address and finish setting up your {name} account. The link expires in {hours, plural, one {# hour} other {# hours}}.",
        { name: "", hours: 1 },
    );
    i18n("Confirm email");
    i18n(
        "If you didn't sign up for {name}, you can safely ignore this message.",
        { name: "" },
    );
}
