import type { ChangeView } from "@/lib/knowledge/change-proposals";

/**
 * Whether applying a change loses nothing and is easy to put right by hand.
 * Any other is not selected when a proposal opens, and an agent applies it
 * only with the person's consent to what it does.
 */
export function isHarmlessChange(op: ChangeView["op"]): boolean {
    switch (op) {
        case "not_duplicates":
        case "update_record":
        case "add_name":
        case "rename_type":
        case "keep_type":
        case "rename_relation":
        case "keep_relation":
        case "create_relation":
        case "create_type":
        case "create_thing":
            return true;
        default:
            return false;
    }
}
