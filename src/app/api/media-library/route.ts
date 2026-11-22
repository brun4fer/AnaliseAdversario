import { handleRouteError, ok } from "@/lib/api-response";
import { requireAreaUser } from "@/lib/auth";
import { serializeMediaAsset } from "@/lib/media-library";
import { mediaPrisma } from "@/lib/media-prisma";
import { ensureMediaWorkspace } from "@/lib/media-workspace";

export async function GET() {
  try {
    const { appId, mediaWorkspace } = await ensureMediaWorkspace((await requireAreaUser("analysis")).user);
    const assets = await mediaPrisma.mediaAsset.findMany({
      where: { mediaWorkspaceId: mediaWorkspace.id, createdByAppId: appId, storageStatus: "READY" },
      orderBy: { uploadedAt: "desc" },
      take: 200,
    });
    return ok({ assets: assets.map(serializeMediaAsset) });
  } catch (error) {
    return handleRouteError(error);
  }
}
