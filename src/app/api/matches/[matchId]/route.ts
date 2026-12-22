import { handleRouteError, noContent, ok, readJson } from "@/lib/api-response";
import { deleteMatch, getMatchDetail, updateMatch } from "@/lib/data-store";
import type { UpdateMatchInput } from "@/lib/domain";
import { requireAreaUser } from "@/lib/auth";
import { filterMomentSubMoments, normalizeAnalysisPerspective } from "@/lib/analysis-perspective";

type Context = {
  params: Promise<{ matchId: string }>;
};

export async function GET(request: Request, context: Context) {
  try {
    const { user } = await requireAreaUser(["dashboard", "reports", "analysis"]);
    const { matchId } = await context.params;
    const match = await getMatchDetail(matchId, user.id);
    if (!match) {
      return Response.json({ error: "Match not found." }, { status: 404 });
    }
    const perspective = new URL(request.url).searchParams.get("perspective");
    return ok(perspective ? { ...match, moments: match.moments.map((moment) => filterMomentSubMoments(moment, normalizeAnalysisPerspective(perspective))) } : match);
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PATCH(request: Request, context: Context) {
  try {
    await requireAreaUser(["dashboard", "analysis"]);
    const { matchId } = await context.params;
    const body = await readJson<UpdateMatchInput>(request);
    return ok(await updateMatch(matchId, body));
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function DELETE(_request: Request, context: Context) {
  try {
    await requireAreaUser(["dashboard", "analysis"]);
    const { matchId } = await context.params;
    await deleteMatch(matchId);
    return noContent();
  } catch (error) {
    return handleRouteError(error);
  }
}
