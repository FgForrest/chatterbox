import type { McpToolDef } from "@/lib/mcp/registry";
import { CURATION_TOOLS } from "@/lib/mcp/tools/curation";
import { KNOWLEDGE_TOOLS } from "@/lib/mcp/tools/knowledge";
import { MAIL_TOOLS } from "@/lib/mcp/tools/mail";
import { MEETING_TOOLS } from "@/lib/mcp/tools/meetings";
import { PROFILE_TOOLS } from "@/lib/mcp/tools/profiles";
import { RECORDING_CARE_TOOLS } from "@/lib/mcp/tools/recording-care";
import { RECORDING_PROPOSAL_TOOLS } from "@/lib/mcp/tools/recording-proposals";
import { RECORDING_SPEAKER_TOOLS } from "@/lib/mcp/tools/recording-speakers";
import { RECORDING_TOOLS } from "@/lib/mcp/tools/recordings";
import { getScreenshot } from "@/lib/mcp/tools/screenshots";
import { SUMMARY_TOOLS } from "@/lib/mcp/tools/summaries";
import { TASK_TOOLS } from "@/lib/mcp/tools/tasks";
import { TRANSCRIPT_TOOLS } from "@/lib/mcp/tools/transcripts";

/** Every tool of the external MCP server, in listing order. */
export const ALL_TOOLS: readonly McpToolDef[] = [
    ...KNOWLEDGE_TOOLS,
    ...CURATION_TOOLS,
    ...RECORDING_TOOLS,
    ...RECORDING_CARE_TOOLS,
    ...RECORDING_SPEAKER_TOOLS,
    ...RECORDING_PROPOSAL_TOOLS,
    ...TRANSCRIPT_TOOLS,
    getScreenshot,
    ...SUMMARY_TOOLS,
    ...TASK_TOOLS,
    ...MAIL_TOOLS,
    ...MEETING_TOOLS,
    ...PROFILE_TOOLS,
];
