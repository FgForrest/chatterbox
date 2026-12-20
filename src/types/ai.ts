import type { TemplateConfiguration } from "@/lib/ai/prompt-templates";

export type PromptPreset =
    | "default"
    | "meetings"
    | "lectures"
    | "phone-calls"
    | "audio-blog"
    | "idea-stormer";

/** Title templates are the shared prompt-template model. */
export type PromptConfiguration = TemplateConfiguration;
