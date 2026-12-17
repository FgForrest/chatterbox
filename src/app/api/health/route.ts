import { NextResponse } from "next/server";

// Answered without a sign-in, so it must not say which version runs.
export async function GET() {
    return NextResponse.json({ status: "ok" });
}
