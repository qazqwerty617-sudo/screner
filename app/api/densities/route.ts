import { getEngine } from "@/lib/density-engine"

export const dynamic = "force-dynamic"

export async function GET() {
  const engine = getEngine()
  return Response.json(engine.getSnapshot())
}
