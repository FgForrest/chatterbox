import { redirect } from "next/navigation";

export function GET() {
    redirect("https://github.com/riffado/riffado/blob/main/CHANGELOG.md");
}
