import type { TestDatabase } from "@/tests/integration/postgres";

export const learnFinishDb: { current?: TestDatabase } = {};
export const learnFinishDbProxy = new Proxy(
    {},
    {
        get(_target, key: keyof TestDatabase) {
            const value = learnFinishDb.current?.[key];
            return typeof value === "function"
                ? value.bind(learnFinishDb.current)
                : value;
        },
    },
);

export const learnFinishEnv = {
    IS_HOSTED: false,
    SELF_HOST_MODE: "shared",
    AUTHZ_MODE: "local",
    ORG_ACCOUNT_EMAIL: "org@example.test",
    ORG_ACCOUNT_PASSWORD: "test-password",
    ENCRYPTION_KEY:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
    AUTO_SUMMARY_RATE_LIMIT_PER_HOUR: 100,
    DATABASE_URL: "postgres://unused",
};
