import { brandColors } from "./brand-colors";

export const emailStyles = {
    main: {
        backgroundColor: brandColors.background,
        fontFamily:
            '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
        padding: "0",
        margin: "0",
        WebkitFontSmoothing: "antialiased",
        MozOsxFontSmoothing: "grayscale",
    },

    container: {
        backgroundColor: brandColors.white,
        margin: "0 auto",
        padding: "0",
        width: "100%",
        maxWidth: "600px",
    },

    header: {
        padding: "24px 20px",
        textAlign: "center" as const,
        borderBottom: `1px solid ${brandColors.borderDark}`,
    },

    logo: {
        display: "inline-block",
        width: "32px",
        height: "32px",
        margin: "0 auto",
        verticalAlign: "middle",
    },

    content: {
        padding: "32px 20px",
        backgroundColor: brandColors.white,
    },

    h1: {
        color: brandColors.foreground,
        fontSize: "24px",
        fontWeight: "600",
        margin: "0 0 12px 0",
        lineHeight: "1.3",
        letterSpacing: "-0.01em",
    },

    text: {
        color: brandColors.foreground,
        fontSize: "16px",
        lineHeight: "1.6",
        margin: "0 0 16px 0",
    },

    recordingList: {
        margin: "24px 0",
        padding: "0",
    },

    recordingItem: {
        display: "block",
        padding: "16px 0",
        borderBottom: `1px solid ${brandColors.borderLight}`,
        textDecoration: "none",
        color: brandColors.foreground,
    },

    recordingItemLast: {
        borderBottom: "none",
    },

    recordingName: {
        fontSize: "16px",
        fontWeight: "500",
        margin: "0 0 6px 0",
        lineHeight: "1.4",
        color: brandColors.foreground,
    },

    recordingMeta: {
        fontSize: "13px",
        color: brandColors.mutedForeground,
        fontFamily:
            'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
        letterSpacing: "0.01em",
    },

    buttonSection: {
        margin: "32px 0",
        textAlign: "center" as const,
    },

    button: {
        display: "inline-block",
        backgroundColor: brandColors.primary,
        color: brandColors.white,
        fontSize: "16px",
        fontWeight: "500",
        textDecoration: "none",
        padding: "14px 32px",
        borderRadius: "6px",
        border: "none",
        lineHeight: "1.5",
        minWidth: "200px",
    },

    footer: {
        padding: "24px 20px",
        borderTop: `1px solid ${brandColors.borderLight}`,
        backgroundColor: brandColors.background,
        textAlign: "center" as const,
    },

    footerText: {
        color: brandColors.mutedForeground,
        fontSize: "13px",
        lineHeight: "1.5",
        margin: "0 0 8px 0",
    },

    link: {
        color: brandColors.primary,
        textDecoration: "underline",
    },
};
