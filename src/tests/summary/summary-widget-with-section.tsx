import type { ComponentProps } from "react";
import { SummaryWidget } from "@/components/summary/summary-widget";
import { useWorkflowSection } from "@/hooks/use-workflow-section";

/** The summary widget with the fold state its item panel normally holds. */
export function SummaryWidgetWithSection(
    props: Omit<ComponentProps<typeof SummaryWidget>, "section">,
) {
    const section = useWorkflowSection(props.itemId, props.widget);
    return <SummaryWidget {...props} section={section} />;
}
