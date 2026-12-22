import { randomUUID } from "node:crypto";
import { mapInBatches, missingDefaultShortcuts, runSingleFlight } from "@/lib/default-bootstrap";
import type {
  Match,
  MatchAnalysis,
  MatchScoreEvent,
  MomentType,
  Prisma,
  ShortcutSetting,
  SubMomentType,
  Video,
} from "@prisma/client";

import {
  buildDefaultShortcuts,
  defaultMomentTypes,
  defaultSubMomentTypes,
} from "@/lib/defaults";
import type {
  CreateMatchInput,
  CreateMomentInput,
  CreateSubMomentInput,
  MatchDetail,
  MatchAnalysisPerspective,
  MatchAnalysisRecord,
  MatchRecord,
  MatchScoreEventRecord,
  MatchSummary,
  MomentRecord,
  MomentTypeRecord,
  SettingsPayload,
  ShortcutSettingRecord,
  SubMomentRecord,
  SubMomentTypeRecord,
  UpdateMatchInput,
  UpdateMomentInput,
  UpdateSubMomentInput,
  VideoMetadataInput,
  VideoRecord,
} from "@/lib/domain";
import { hasDatabaseUrl, prisma } from "@/lib/prisma";
import { requireCurrentUserId } from "@/lib/auth";
import { removeMediaReference } from "@/lib/media-library";
import { mediaPrisma } from "@/lib/media-prisma";
import { abortMediaMultipartUpload } from "@/lib/media-r2";
import { ensureMediaWorkspace } from "@/lib/media-workspace";
import { abortMultipartUpload, deleteR2Object } from "@/lib/r2";

type MemoryMoment = Omit<MomentRecord, "momentType" | "subMoments">;
type MemorySubMoment = Omit<SubMomentRecord, "subMomentType">;

type MemoryStore = {
  matches: MatchRecord[];
  matchAnalyses: Array<Omit<MatchAnalysisRecord, "analysedTeamName">>;
  videos: VideoRecord[];
  momentTypes: MomentTypeRecord[];
  moments: MemoryMoment[];
  subMomentTypes: SubMomentTypeRecord[];
  subMoments: MemorySubMoment[];
  shortcuts: ShortcutSettingRecord[];
  scoreEvents: MatchScoreEventRecord[];
};

type MatchWithClubs = Match & {
  homeClub?: { name: string; shortName: string | null; logoDataUrl: string | null } | null;
  awayClub?: { name: string; shortName: string | null; logoDataUrl: string | null } | null;
};

type PrismaMomentWithRelations = Prisma.MomentGetPayload<{
  include: {
    momentType: true;
    subMoments: {
      include: {
        subMomentType: true;
      };
    };
  };
}>;

type PrismaSubMomentWithType = Prisma.SubMomentGetPayload<{
  include: {
    subMomentType: true;
  };
}>;

const globalForStore = globalThis as unknown as {
  memoryStore?: MemoryStore;
  databaseDefaultsReadyFor?: Set<string>;
  databaseDefaultsVersion?: string;
  databaseDefaultsPending?: Map<string, Promise<void>>;
};

const databaseDefaultsVersion = "2026-07-english-defaults";

const legacyMomentTypeCodeMappings = [
  { from: "OD", to: "DO" },
  { from: "TO", to: "OT" },
  { from: "TD", to: "DT" },
  { from: "BPD", to: "DSP" },
  { from: "BPO", to: "OSP" },
  { from: "BP", to: "OSP" },
] as const;

const legacySubMomentTypeCodeMappings = [
  { from: "OO_PONTAPE_SAIDA", to: "OO_KICKOFF" },
  { from: "OO_SAIDA_GR", to: "OO_GOALKEEPER_BUILDUP" },
  { from: "OO_CONSTRUCAO", to: "OO_BUILDUP" },
  { from: "OO_CRIACAO", to: "OO_CHANCE_CREATION" },
  { from: "OO_CORREDOR_DIREITO", to: "OO_RIGHT_CHANNEL" },
  { from: "OO_CORREDOR_ESQUERDO", to: "OO_LEFT_CHANNEL" },
  { from: "OO_FINALIZACAO", to: "OO_FINISHING" },
  { from: "OO_GOLO", to: "OO_GOAL" },
  { from: "OD_SAIDA_GR", to: "DO_GOALKEEPER_BUILDUP" },
  { from: "OD_BLOCO_ALTO", to: "DO_HIGH_BLOCK" },
  { from: "OD_BLOCO_MEDIO", to: "DO_MID_BLOCK" },
  { from: "OD_BLOCO_BAIXO", to: "DO_LOW_BLOCK" },
  { from: "OD_CORREDOR_DIREITO", to: "DO_RIGHT_CHANNEL" },
  { from: "OD_CORREDOR_ESQUERDO", to: "DO_LEFT_CHANNEL" },
  { from: "OD_FINALIZACAO", to: "DO_FINISHING" },
  { from: "OD_GOLO", to: "DO_GOAL" },
  { from: "TO_RECUPERACAO_MCD", to: "OT_DEFENSIVE_HALF_RECOVERY" },
  { from: "TO_RECUPERACAO_MCO", to: "OT_ATTACKING_HALF_RECOVERY" },
  { from: "TO_FINALIZACAO", to: "OT_FINISHING" },
  { from: "TO_GOLO", to: "OT_GOAL" },
  { from: "TD_RECUPERACAO_MCD", to: "DT_DEFENSIVE_HALF_RECOVERY" },
  { from: "TD_RECUPERACAO_MCO", to: "DT_ATTACKING_HALF_RECOVERY" },
  { from: "TD_FINALIZACAO", to: "DT_FINISHING" },
  { from: "TD_GOLO", to: "DT_GOAL" },
  { from: "BP_CANTO", to: "SP_CORNER" },
  { from: "BP_LANCAMENTO", to: "SP_THROW_IN" },
  { from: "BP_LIVRE", to: "SP_FREE_KICK" },
  { from: "BP_PENALTI", to: "SP_PENALTY" },
  { from: "BP_FINALIZACAO", to: "SP_FINISHING" },
  { from: "BP_GOLO", to: "SP_GOAL" },
] as const;

function now() {
  return new Date().toISOString();
}

function id() {
  return randomUUID();
}

function getMemoryStore() {
  if (!globalForStore.memoryStore) {
    globalForStore.memoryStore = {
      matches: [],
      matchAnalyses: [],
      videos: [],
      momentTypes: defaultMomentTypes.map((type) => ({ ...type })),
      moments: [],
      subMomentTypes: defaultSubMomentTypes.map((type) => ({ ...type })),
      subMoments: [],
      shortcuts: buildDefaultShortcuts(defaultMomentTypes).map((shortcut) => ({ ...shortcut })),
      scoreEvents: [],
    };
  }

  return globalForStore.memoryStore;
}

function shouldUseDatabase() {
  return hasDatabaseUrl();
}

async function ensureDatabaseDefaults(ownerId: string) {
  if (!shouldUseDatabase()) return;
  if (globalForStore.databaseDefaultsVersion !== databaseDefaultsVersion) {
    globalForStore.databaseDefaultsReadyFor = new Set();
    globalForStore.databaseDefaultsVersion = databaseDefaultsVersion;
  }
  if (globalForStore.databaseDefaultsReadyFor?.has(ownerId)) return;
  globalForStore.databaseDefaultsPending ??= new Map();
  await runSingleFlight(globalForStore.databaseDefaultsPending, `${databaseDefaultsVersion}:${ownerId}`, async () => {
    const savedMomentTypes = await mapInBatches(defaultMomentTypes, 4, async (type) => mapMomentType(await prisma.momentType.upsert({
      where: { ownerId_code: { ownerId, code: type.code } },
      update: { name: type.name, color: type.color, defaultShortcut: type.defaultShortcut },
      create: { id: `${ownerId}-${type.id}`, ownerId, name: type.name, code: type.code, color: type.color, defaultShortcut: type.defaultShortcut },
    })));

    await mapInBatches(defaultSubMomentTypes, 4, (type) => prisma.subMomentType.upsert({
      where: { ownerId_code: { ownerId, code: type.code } },
      update: { name: type.name, requiresFieldLocation: type.requiresFieldLocation, requiresGoalLocation: type.requiresGoalLocation },
      create: { id: `${ownerId}-${type.id}`, ownerId, name: type.name, code: type.code, sortOrder: type.sortOrder, requiresFieldLocation: type.requiresFieldLocation, requiresGoalLocation: type.requiresGoalLocation },
    }));

    await deleteUnusedLegacySubMomentTypes();
    const defaults = buildDefaultShortcuts(savedMomentTypes);
    const existing = await prisma.shortcutSetting.findMany({ where: { ownerId }, select: { actionType: true, targetType: true, targetId: true } });
    const missing = missingDefaultShortcuts(defaults, existing);
    if (missing.length) await prisma.shortcutSetting.createMany({
      data: missing.map((shortcut) => ({ id: `${ownerId}-${shortcut.id}`, ownerId, actionType: shortcut.actionType, targetType: shortcut.targetType, targetId: shortcut.targetId, key: shortcut.key })),
      skipDuplicates: true,
    });
    globalForStore.databaseDefaultsReadyFor?.add(ownerId);
  });
}

function mapMatch(match: MatchWithClubs): MatchRecord {
  return {
    id: match.id,
    title: match.title,
    teamName: match.teamName,
    opponentName: match.opponentName,
    matchDate: match.matchDate?.toISOString() ?? null,
    competition: match.competition,
    venue: match.venue,
    notes: match.notes,
    roundName: match.roundName,
    seasonId: match.seasonId,
    homeClubId: match.homeClubId,
    awayClubId: match.awayClubId,
    homeTeamColor: match.homeTeamColor,
    awayTeamColor: match.awayTeamColor,
    scoreboardEnabled: match.scoreboardEnabled,
    competitionId: match.competitionId,
    firstHalfStartSeconds: match.firstHalfStartSeconds,
    firstHalfEndSeconds: match.firstHalfEndSeconds,
    secondHalfStartSeconds: match.secondHalfStartSeconds,
    secondHalfEndSeconds: match.secondHalfEndSeconds,
    homeClubName: match.homeClubName ?? match.homeClub?.name ?? null,
    homeClubShortName: match.homeClubShortName ?? match.homeClub?.shortName ?? null,
    homeClubLogoDataUrl: match.homeClubLogoDataUrl ?? match.homeClub?.logoDataUrl ?? null,
    awayClubName: match.awayClubName ?? match.awayClub?.name ?? null,
    awayClubShortName: match.awayClubShortName ?? match.awayClub?.shortName ?? null,
    awayClubLogoDataUrl: match.awayClubLogoDataUrl ?? match.awayClub?.logoDataUrl ?? null,
    createdAt: match.createdAt.toISOString(),
    updatedAt: match.updatedAt.toISOString(),
  };
}

function mapScoreEvent(event: MatchScoreEvent): MatchScoreEventRecord {
  return {
    id: event.id,
    matchId: event.matchId,
    timeSeconds: event.timeSeconds,
    homeScore: event.homeScore,
    awayScore: event.awayScore,
    homeRedCards: event.homeRedCards ?? 0,
    awayRedCards: event.awayRedCards ?? 0,
    createdAt: event.createdAt.toISOString(),
    updatedAt: event.updatedAt.toISOString(),
  };
}

function mapMatchAnalysis(analysis: MatchAnalysis, match: Pick<MatchRecord, "teamName" | "opponentName">): MatchAnalysisRecord {
  const perspective = analysis.perspective === "team" ? "team" : "opponent";
  return {
    id: analysis.id,
    matchId: analysis.matchId,
    perspective,
    analysedTeamName: perspective === "team" ? match.teamName || match.opponentName : match.opponentName,
    createdAt: analysis.createdAt.toISOString(),
    updatedAt: analysis.updatedAt.toISOString(),
  };
}

function hydrateMemoryMatchAnalysis(
  analysis: Omit<MatchAnalysisRecord, "analysedTeamName">,
  match: Pick<MatchRecord, "teamName" | "opponentName">,
): MatchAnalysisRecord {
  return {
    ...analysis,
    analysedTeamName: analysis.perspective === "team" ? match.teamName || match.opponentName : match.opponentName,
  };
}

function mapVideo(video: Video): VideoRecord {
  return {
    id: video.id,
    matchId: video.matchId,
    fileName: video.fileName,
    fileSize: Number(video.fileSize),
    durationSeconds: video.durationSeconds,
    mimeType: video.mimeType,
    lastModified: video.lastModified?.toISOString() ?? null,
    storageType: video.storageType === "r2" ? "r2" : "local",
    storageStatus: video.storageStatus,
    uploadedAt: video.uploadedAt?.toISOString() ?? null,
    createdAt: video.createdAt.toISOString(),
    updatedAt: video.updatedAt.toISOString(),
  };
}

function mapMomentType(type: MomentType): MomentTypeRecord {
  return {
    id: type.id,
    name: type.name,
    code: type.code,
    color: type.color,
    defaultShortcut: type.defaultShortcut,
    createdAt: type.createdAt.toISOString(),
    updatedAt: type.updatedAt.toISOString(),
  };
}

function mapSubMomentType(type: SubMomentType): SubMomentTypeRecord {
  return {
    id: type.id,
    name: type.name,
    code: type.code,
    sortOrder: type.sortOrder,
    requiresFieldLocation: type.requiresFieldLocation,
    requiresGoalLocation: type.requiresGoalLocation,
    createdAt: type.createdAt.toISOString(),
    updatedAt: type.updatedAt.toISOString(),
  };
}

function mapShortcut(shortcut: ShortcutSetting): ShortcutSettingRecord {
  return {
    id: shortcut.id,
    actionType: shortcut.actionType,
    targetType: shortcut.targetType,
    targetId: shortcut.targetId,
    key: shortcut.key,
    createdAt: shortcut.createdAt.toISOString(),
    updatedAt: shortcut.updatedAt.toISOString(),
  };
}

function mapSubMoment(subMoment: PrismaSubMomentWithType): SubMomentRecord {
  return {
    id: subMoment.id,
    momentId: subMoment.momentId,
    perspective: subMoment.perspective === "team" ? "team" : "opponent",
    subMomentTypeId: subMoment.subMomentTypeId,
    timeSeconds: subMoment.timeSeconds,
    fieldX: subMoment.fieldX,
    fieldY: subMoment.fieldY,
    goalX: subMoment.goalX,
    goalY: subMoment.goalY,
    notes: subMoment.notes,
    outcome: subMoment.outcome as "positive" | "negative" | null,
    createdAt: subMoment.createdAt.toISOString(),
    updatedAt: subMoment.updatedAt.toISOString(),
    subMomentType: mapSubMomentType(subMoment.subMomentType),
  };
}

function mapMoment(moment: PrismaMomentWithRelations): MomentRecord {
  return {
    id: moment.id,
    matchId: moment.matchId,
    videoId: moment.videoId,
    momentTypeId: moment.momentTypeId,
    startTimeSeconds: moment.startTimeSeconds,
    endTimeSeconds: moment.endTimeSeconds,
    durationSeconds: moment.durationSeconds,
    sortOrder: moment.sortOrder,
    notes: moment.notes,
    outcome: moment.outcome as "positive" | "negative" | null,
    createdAt: moment.createdAt.toISOString(),
    updatedAt: moment.updatedAt.toISOString(),
    momentType: mapMomentType(moment.momentType),
    subMoments: moment.subMoments.map(mapSubMoment),
  };
}

function normalizeDateInput(date?: string | null) {
  if (!date) {
    return null;
  }

  const parsed = new Date(date);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function normalizeOptionalText(value?: string | null) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function normalizeMatchColor(value: string | undefined, fallback: string) {
  const normalized = value?.trim().toUpperCase() || fallback;
  if (!/^#[0-9A-F]{6}$/.test(normalized)) throw new Error("Invalid match team color.");
  return normalized;
}

function normalizeScoreboardName(value: string | null | undefined, limit: number) {
  if (value === undefined) return undefined;
  const normalized = value?.trim() || null;
  if (normalized && normalized.length > limit) throw new Error(limit === 4 ? "Scoreboard short names can contain up to 4 characters." : "Scoreboard club names can contain up to 100 characters.");
  return normalized;
}

function normalizeScoreboardBadge(value: string | null | undefined) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (value.length > 400_000 || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value)) throw new Error("Use a PNG, JPEG or WebP badge smaller than 250 KB.");
  return value;
}

function momentDuration(start: number, end: number) {
  return Math.max(0, Math.round((end - start) * 10) / 10);
}

function sortByDefaultOrder<T extends { code: string; createdAt: string; name: string }>(
  records: T[],
  defaults: { code: string }[],
) {
  const order = new Map(defaults.map((item, index) => [item.code, index]));

  return [...records].sort((a, b) => {
    const aOrder = order.get(a.code) ?? Number.MAX_SAFE_INTEGER;
    const bOrder = order.get(b.code) ?? Number.MAX_SAFE_INTEGER;

    if (aOrder !== bOrder) {
      return aOrder - bOrder;
    }

    return a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name);
  });
}

function sortSubMomentTypes(records: SubMomentTypeRecord[]) {
  const groupOrder = new Map(["OO", "DO", "OT", "DT", "SP"].map((group, index) => [group, index]));
  return [...records].sort((a, b) => {
    const aGroup = a.code.split("_")[0];
    const bGroup = b.code.split("_")[0];
    const groupDifference = (groupOrder.get(aGroup) ?? Number.MAX_SAFE_INTEGER) - (groupOrder.get(bGroup) ?? Number.MAX_SAFE_INTEGER);
    if (groupDifference !== 0) return groupDifference;
    if (aGroup !== bGroup) return aGroup.localeCompare(bGroup);
    return a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name);
  });
}

async function migrateLegacyMomentTypeCodes() {
  for (const mapping of legacyMomentTypeCodeMappings) {
    const [targetType, legacyTypes] = await Promise.all([
      prisma.momentType.findFirst({ where: { code: mapping.to } }),
      prisma.momentType.findMany({ where: { code: mapping.from } }),
    ]);

    for (const legacyType of legacyTypes) {
      if (targetType && targetType.id !== legacyType.id) {
        await prisma.moment.updateMany({
          where: { momentTypeId: legacyType.id },
          data: { momentTypeId: targetType.id },
        });
        await prisma.shortcutSetting.deleteMany({
          where: { targetType: "momentType", targetId: legacyType.id },
        });
        await prisma.momentType.delete({ where: { id: legacyType.id } });
        continue;
      }

      await prisma.momentType.update({
        where: { id: legacyType.id },
        data: { code: mapping.to },
      });
    }
  }
}

async function migrateLegacySubMomentTypeCodes() {
  for (const mapping of legacySubMomentTypeCodeMappings) {
    const [targetType, legacyTypes] = await Promise.all([
      prisma.subMomentType.findFirst({ where: { code: mapping.to } }),
      prisma.subMomentType.findMany({ where: { code: mapping.from } }),
    ]);

    for (const legacyType of legacyTypes) {
      if (targetType && targetType.id !== legacyType.id) {
        await prisma.subMoment.updateMany({
          where: { subMomentTypeId: legacyType.id },
          data: { subMomentTypeId: targetType.id },
        });
        await prisma.subMomentType.delete({ where: { id: legacyType.id } });
        continue;
      }

      await prisma.subMomentType.update({
        where: { id: legacyType.id },
        data: { code: mapping.to },
      });
    }
  }
}

async function deleteUnusedLegacySubMomentTypes() {
  const legacySubMomentTypes = await prisma.subMomentType.findMany({
    where: {
      code: {
        in: [
          "OPORTUNIDADE",
          "ESPACO",
          "GOLO",
          "REMATE",
          "DEFESA_GR",
          "A_CORRIGIR",
          "PRESSAO_ALTA",
          "BLOCO_BAIXO",
          "ERRO_POSICIONAL",
        ],
      },
    },
    include: { _count: { select: { subMoments: true } } },
  });

  for (const legacyType of legacySubMomentTypes) {
    if (legacyType._count.subMoments === 0) {
      await prisma.subMomentType.delete({ where: { id: legacyType.id } });
    }
  }
}

function hydrateMemorySubMoment(store: MemoryStore, subMoment: MemorySubMoment): SubMomentRecord {
  const subMomentType = store.subMomentTypes.find((type) => type.id === subMoment.subMomentTypeId);
  if (!subMomentType) {
    throw new Error("Submoment type not found.");
  }

  return {
    ...subMoment,
    subMomentType,
  };
}

function hydrateMemoryMoment(store: MemoryStore, moment: MemoryMoment): MomentRecord {
  const momentType = store.momentTypes.find((type) => type.id === moment.momentTypeId);
  if (!momentType) {
    throw new Error("Moment type not found.");
  }

  return {
    ...moment,
    momentType,
    subMoments: store.subMoments
      .filter((subMoment) => subMoment.momentId === moment.id)
      .map((subMoment) => hydrateMemorySubMoment(store, subMoment))
      .sort((a, b) => (a.timeSeconds ?? 0) - (b.timeSeconds ?? 0)),
  };
}

export async function listSettings(ownerId: string): Promise<SettingsPayload> {
  if (shouldUseDatabase()) {
    await ensureDatabaseDefaults(ownerId);
    const [momentTypes, subMomentTypes, shortcuts] = await Promise.all([
      prisma.momentType.findMany({ where: { ownerId }, orderBy: { createdAt: "asc" } }),
      prisma.subMomentType.findMany({ where: { ownerId }, orderBy: { createdAt: "asc" } }),
      prisma.shortcutSetting.findMany({ where: { ownerId }, orderBy: { createdAt: "asc" } }),
    ]);

    return {
      momentTypes: sortByDefaultOrder(momentTypes.map(mapMomentType), defaultMomentTypes),
      subMomentTypes: sortSubMomentTypes(subMomentTypes.map(mapSubMomentType)),
      shortcuts: shortcuts.map(mapShortcut),
    };
  }

  const store = getMemoryStore();
  return {
    momentTypes: sortByDefaultOrder(store.momentTypes, defaultMomentTypes),
    subMomentTypes: sortSubMomentTypes(store.subMomentTypes),
    shortcuts: store.shortcuts,
  };
}

export async function listMatches(ownerId: string, compact = false): Promise<MatchSummary[]> {
  if (shouldUseDatabase()) {
    await ensureDatabaseDefaults(ownerId);
    if (compact) {
      // The dashboard and reports list never display scoreboard badges. Avoid
      // loading the same potentially large base64 images for every match.
      const matches = await prisma.match.findMany({
        where: { ownerId },
        omit: { homeClubLogoDataUrl: true, awayClubLogoDataUrl: true },
        include: {
          homeClub: { select: { name: true, shortName: true } },
          awayClub: { select: { name: true, shortName: true } },
          videos: { orderBy: { updatedAt: "desc" }, take: 1 },
          analyses: { orderBy: { createdAt: "asc" } },
          _count: { select: { moments: true } },
        },
        orderBy: { updatedAt: "desc" },
      });
      return matches.map((match) => {
        const mappedMatch = mapMatch({
          ...match,
          homeClubLogoDataUrl: null,
          awayClubLogoDataUrl: null,
          homeClub: match.homeClub ? { ...match.homeClub, logoDataUrl: null } : null,
          awayClub: match.awayClub ? { ...match.awayClub, logoDataUrl: null } : null,
        });
        return { ...mappedMatch, video: match.videos[0] ? mapVideo(match.videos[0]) : null, momentCount: match._count.moments, analyses: match.analyses.map((analysis) => mapMatchAnalysis(analysis, mappedMatch)) };
      });
    }
    const matches = await prisma.match.findMany({
      where: { ownerId },
      include: {
        homeClub: { select: { name: true, shortName: true, logoDataUrl: true } },
        awayClub: { select: { name: true, shortName: true, logoDataUrl: true } },
        videos: { orderBy: { updatedAt: "desc" }, take: 1 },
        analyses: { orderBy: { createdAt: "asc" } },
        _count: { select: { moments: true } },
      },
      orderBy: { updatedAt: "desc" },
    });

    return matches.map((match) => {
      const mappedMatch = mapMatch(match);
      return {
        ...mappedMatch,
        video: match.videos[0] ? mapVideo(match.videos[0]) : null,
        momentCount: match._count.moments,
        analyses: match.analyses.map((analysis) => mapMatchAnalysis(analysis, mappedMatch)),
      };
    });
  }

  const store = getMemoryStore();
  return store.matches
    .map((match) => ({
      ...match,
      video: store.videos.find((video) => video.matchId === match.id) ?? null,
      momentCount: store.moments.filter((moment) => moment.matchId === match.id).length,
      analyses: store.matchAnalyses.filter((analysis) => analysis.matchId === match.id).map((analysis) => hydrateMemoryMatchAnalysis(analysis, match)),
    }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getMatchDetail(matchId: string, ownerId: string): Promise<MatchDetail | null> {
  if (shouldUseDatabase()) {
    await ensureDatabaseDefaults(ownerId);
    const match = await prisma.match.findUnique({
      where: { id: matchId, ownerId },
      include: {
        homeClub: { select: { name: true, shortName: true, logoDataUrl: true } },
        awayClub: { select: { name: true, shortName: true, logoDataUrl: true } },
        videos: { orderBy: { updatedAt: "desc" }, take: 1 },
        analyses: { orderBy: { createdAt: "asc" } },
        scoreEvents: { orderBy: [{ timeSeconds: "asc" }, { createdAt: "asc" }] },
        moments: {
          include: {
            momentType: true,
            subMoments: {
              include: { subMomentType: true },
              orderBy: { createdAt: "asc" },
            },
          },
          orderBy: { startTimeSeconds: "asc" },
        },
      },
    });

    if (!match) {
      return null;
    }

    const mappedMatch = mapMatch(match);
    return {
      ...mappedMatch,
      video: match.videos[0] ? mapVideo(match.videos[0]) : null,
      momentCount: match.moments.length,
      analyses: match.analyses.map((analysis) => mapMatchAnalysis(analysis, mappedMatch)),
      moments: match.moments.map(mapMoment),
      scoreEvents: match.scoreEvents.map(mapScoreEvent),
    };
  }

  const store = getMemoryStore();
  const match = store.matches.find((item) => item.id === matchId);
  if (!match) {
    return null;
  }

  const moments = store.moments
    .filter((moment) => moment.matchId === matchId)
    .map((moment) => hydrateMemoryMoment(store, moment))
    .sort((a, b) => a.startTimeSeconds - b.startTimeSeconds);

  return {
    ...match,
    video: store.videos.find((video) => video.matchId === matchId) ?? null,
    momentCount: moments.length,
    analyses: store.matchAnalyses.filter((analysis) => analysis.matchId === matchId).map((analysis) => hydrateMemoryMatchAnalysis(analysis, match)),
    moments,
    scoreEvents: store.scoreEvents.filter((event) => event.matchId === matchId).sort((a, b) => a.timeSeconds - b.timeSeconds || a.createdAt.localeCompare(b.createdAt)),
  };
}

export async function createMatch(input: CreateMatchInput): Promise<MatchRecord> {
  const teamName = input.teamName.trim();
  const opponentName = input.opponentName.trim();
  const roundName = input.roundName?.trim();
  const title = input.title?.trim() || `${roundName ? `Round ${roundName}` : "Match"} - ${teamName} vs ${opponentName}`;
  const analysisPerspective = input.analysisPerspective ?? "opponent";

  if (!teamName || !opponentName || !roundName) {
    throw new Error("The round and both teams are required.");
  }
  if (analysisPerspective !== "team" && analysisPerspective !== "opponent") {
    throw new Error("Choose the team to analyse.");
  }
  if (input.homeClubId && input.homeClubId === input.awayClubId) {
    throw new Error("The home and away teams must be different.");
  }

  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    await ensureDatabaseDefaults(ownerId);
    if (!input.seasonId || !input.competitionId || !input.homeClubId || !input.awayClubId) {
      throw new Error("Season, competition and teams are required.");
    }
    const selectedCompetition = await prisma.competition.findFirst({
      where: { id: input.competitionId, seasonId: input.seasonId, ownerId },
      include: { clubs: { where: { id: { in: [input.homeClubId, input.awayClubId] }, ownerId }, select: { id: true } } },
    });
    if (!selectedCompetition || selectedCompetition.clubs.length !== 2) {
      throw new Error("The selected competition or teams do not belong to this season.");
    }
    const match = await prisma.match.create({
      data: {
        ownerId,
        title,
        teamName,
        opponentName,
        matchDate: normalizeDateInput(input.matchDate),
        competition: normalizeOptionalText(input.competition),
        venue: normalizeOptionalText(input.venue),
        notes: normalizeOptionalText(input.notes),
        roundName: normalizeOptionalText(input.roundName),
        seasonId: normalizeOptionalText(input.seasonId),
        homeClubId: normalizeOptionalText(input.homeClubId),
        awayClubId: normalizeOptionalText(input.awayClubId),
        homeTeamColor: normalizeMatchColor(input.homeTeamColor, "#D91E36"),
        awayTeamColor: normalizeMatchColor(input.awayTeamColor, "#1D4ED8"),
        scoreboardEnabled: input.scoreboardEnabled ?? false,
        competitionId: normalizeOptionalText(input.competitionId),
        analyses: {
          create: [
            { ownerId, perspective: "opponent" },
            { ownerId, perspective: "team" },
          ],
        },
      },
      include: { homeClub: true, awayClub: true },
    });
    return mapMatch(match);
  }

  const store = getMemoryStore();
  const createdAt = now();
  const match: MatchRecord = {
    id: id(),
    title,
    teamName,
    opponentName,
    matchDate: normalizeDateInput(input.matchDate)?.toISOString() ?? null,
    competition: normalizeOptionalText(input.competition),
    venue: normalizeOptionalText(input.venue),
    notes: normalizeOptionalText(input.notes),
    roundName: normalizeOptionalText(input.roundName),
    seasonId: normalizeOptionalText(input.seasonId),
    homeClubId: normalizeOptionalText(input.homeClubId),
    awayClubId: normalizeOptionalText(input.awayClubId),
    homeTeamColor: normalizeMatchColor(input.homeTeamColor, "#D91E36"),
    awayTeamColor: normalizeMatchColor(input.awayTeamColor, "#1D4ED8"),
    scoreboardEnabled: input.scoreboardEnabled ?? false,
    competitionId: normalizeOptionalText(input.competitionId),
    firstHalfStartSeconds: input.firstHalfStartSeconds ?? null,
    firstHalfEndSeconds: input.firstHalfEndSeconds ?? null,
    secondHalfStartSeconds: input.secondHalfStartSeconds ?? null,
    secondHalfEndSeconds: input.secondHalfEndSeconds ?? null,
    homeClubName: null,
    homeClubShortName: null,
    homeClubLogoDataUrl: null,
    awayClubName: null,
    awayClubShortName: null,
    awayClubLogoDataUrl: null,
    createdAt,
    updatedAt: createdAt,
  };
  store.matches.push(match);
  store.matchAnalyses.push(
    { id: id(), matchId: match.id, perspective: "opponent", createdAt, updatedAt: createdAt },
    { id: id(), matchId: match.id, perspective: "team", createdAt, updatedAt: createdAt },
  );
  return match;
}

export async function saveMatchAnalysis(matchId: string, perspective: MatchAnalysisPerspective): Promise<MatchAnalysisRecord> {
  if (perspective !== "opponent" && perspective !== "team") throw new Error("Invalid analysis perspective.");

  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const match = await prisma.match.findFirst({ where: { id: matchId, ownerId } });
    if (!match) throw new Error("Match not found.");
    if (perspective === "team" && !match.teamName) throw new Error("The second team is not configured for this match.");
    const analysis = await prisma.matchAnalysis.upsert({
      where: { matchId_perspective: { matchId, perspective } },
      update: { ownerId },
      create: { matchId, ownerId, perspective },
    });
    return mapMatchAnalysis(analysis, mapMatch(match));
  }

  const store = getMemoryStore();
  const match = store.matches.find((item) => item.id === matchId);
  if (!match) throw new Error("Match not found.");
  if (perspective === "team" && !match.teamName) throw new Error("The second team is not configured for this match.");
  const existing = store.matchAnalyses.find((analysis) => analysis.matchId === matchId && analysis.perspective === perspective);
  if (existing) return hydrateMemoryMatchAnalysis(existing, match);
  const createdAt = now();
  const analysis = { id: id(), matchId, perspective, createdAt, updatedAt: createdAt };
  store.matchAnalyses.push(analysis);
  return hydrateMemoryMatchAnalysis(analysis, match);
}

export async function updateMatch(matchId: string, input: UpdateMatchInput): Promise<MatchRecord> {
  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const currentMatch = await prisma.match.findFirst({ where: { id: matchId, ownerId } });
    if (!currentMatch) throw new Error("Match not found.");
    const seasonId = input.seasonId === undefined ? currentMatch.seasonId : input.seasonId;
    const competitionId = input.competitionId === undefined ? currentMatch.competitionId : input.competitionId;
    const homeClubId = input.homeClubId === undefined ? currentMatch.homeClubId : input.homeClubId;
    const awayClubId = input.awayClubId === undefined ? currentMatch.awayClubId : input.awayClubId;
    if (seasonId && competitionId && homeClubId && awayClubId) {
      const competition = await prisma.competition.findFirst({ where: { id: competitionId, seasonId, ownerId }, include: { clubs: { where: { id: { in: [homeClubId, awayClubId] }, ownerId }, select: { id: true } } } });
      if (!competition || competition.clubs.length !== 2) throw new Error("Invalid season, competition or teams.");
    }
    const match = await prisma.match.update({
      where: { id: matchId, ownerId },
      data: {
        ...(input.title !== undefined ? { title: input.title.trim() } : {}),
        ...(input.teamName !== undefined ? { teamName: input.teamName.trim() } : {}),
        ...(input.opponentName !== undefined ? { opponentName: input.opponentName.trim() } : {}),
        ...(input.matchDate !== undefined ? { matchDate: normalizeDateInput(input.matchDate) } : {}),
        ...(input.competition !== undefined ? { competition: normalizeOptionalText(input.competition) } : {}),
        ...(input.venue !== undefined ? { venue: normalizeOptionalText(input.venue) } : {}),
        ...(input.notes !== undefined ? { notes: normalizeOptionalText(input.notes) } : {}),
        ...(input.roundName !== undefined ? { roundName: normalizeOptionalText(input.roundName) } : {}),
        ...(input.seasonId !== undefined ? { seasonId: normalizeOptionalText(input.seasonId) } : {}),
        ...(input.homeClubId !== undefined ? { homeClubId: normalizeOptionalText(input.homeClubId) } : {}),
        ...(input.awayClubId !== undefined ? { awayClubId: normalizeOptionalText(input.awayClubId) } : {}),
        ...(input.homeTeamColor !== undefined ? { homeTeamColor: normalizeMatchColor(input.homeTeamColor, currentMatch.homeTeamColor) } : {}),
        ...(input.awayTeamColor !== undefined ? { awayTeamColor: normalizeMatchColor(input.awayTeamColor, currentMatch.awayTeamColor) } : {}),
        ...(input.scoreboardEnabled !== undefined ? { scoreboardEnabled: input.scoreboardEnabled } : {}),
        ...(input.homeClubName !== undefined ? { homeClubName: normalizeScoreboardName(input.homeClubName, 100) } : {}),
        ...(input.awayClubName !== undefined ? { awayClubName: normalizeScoreboardName(input.awayClubName, 100) } : {}),
        ...(input.homeClubShortName !== undefined ? { homeClubShortName: normalizeScoreboardName(input.homeClubShortName, 4) } : {}),
        ...(input.awayClubShortName !== undefined ? { awayClubShortName: normalizeScoreboardName(input.awayClubShortName, 4) } : {}),
        ...(input.homeClubLogoDataUrl !== undefined ? { homeClubLogoDataUrl: normalizeScoreboardBadge(input.homeClubLogoDataUrl) } : {}),
        ...(input.awayClubLogoDataUrl !== undefined ? { awayClubLogoDataUrl: normalizeScoreboardBadge(input.awayClubLogoDataUrl) } : {}),
        ...(input.competitionId !== undefined ? { competitionId: normalizeOptionalText(input.competitionId) } : {}),
        ...(input.firstHalfStartSeconds !== undefined ? { firstHalfStartSeconds: input.firstHalfStartSeconds } : {}),
        ...(input.firstHalfEndSeconds !== undefined ? { firstHalfEndSeconds: input.firstHalfEndSeconds } : {}),
        ...(input.secondHalfStartSeconds !== undefined ? { secondHalfStartSeconds: input.secondHalfStartSeconds } : {}),
        ...(input.secondHalfEndSeconds !== undefined ? { secondHalfEndSeconds: input.secondHalfEndSeconds } : {}),
      },
      include: { homeClub: true, awayClub: true },
    });
    return mapMatch(match);
  }

  const store = getMemoryStore();
  const match = store.matches.find((item) => item.id === matchId);
  if (!match) {
    throw new Error("Match not found.");
  }

  if (input.title !== undefined) {
    match.title = input.title.trim();
  }
  if (input.teamName !== undefined) {
    match.teamName = input.teamName.trim() || null;
  }
  if (input.opponentName !== undefined) {
    match.opponentName = input.opponentName.trim();
  }
  if (input.matchDate !== undefined) {
    match.matchDate = normalizeDateInput(input.matchDate)?.toISOString() ?? null;
  }
  if (input.competition !== undefined) {
    match.competition = normalizeOptionalText(input.competition);
  }
  if (input.venue !== undefined) {
    match.venue = normalizeOptionalText(input.venue);
  }
  if (input.notes !== undefined) {
    match.notes = normalizeOptionalText(input.notes);
  }
  if (input.roundName !== undefined) match.roundName = normalizeOptionalText(input.roundName);
  if (input.seasonId !== undefined) match.seasonId = normalizeOptionalText(input.seasonId);
  if (input.homeClubId !== undefined) match.homeClubId = normalizeOptionalText(input.homeClubId);
  if (input.awayClubId !== undefined) match.awayClubId = normalizeOptionalText(input.awayClubId);
  if (input.homeTeamColor !== undefined) match.homeTeamColor = normalizeMatchColor(input.homeTeamColor, match.homeTeamColor);
  if (input.awayTeamColor !== undefined) match.awayTeamColor = normalizeMatchColor(input.awayTeamColor, match.awayTeamColor);
  if (input.scoreboardEnabled !== undefined) match.scoreboardEnabled = input.scoreboardEnabled;
  if (input.homeClubName !== undefined) match.homeClubName = normalizeScoreboardName(input.homeClubName, 100) ?? null;
  if (input.awayClubName !== undefined) match.awayClubName = normalizeScoreboardName(input.awayClubName, 100) ?? null;
  if (input.homeClubShortName !== undefined) match.homeClubShortName = normalizeScoreboardName(input.homeClubShortName, 4) ?? null;
  if (input.awayClubShortName !== undefined) match.awayClubShortName = normalizeScoreboardName(input.awayClubShortName, 4) ?? null;
  if (input.homeClubLogoDataUrl !== undefined) match.homeClubLogoDataUrl = normalizeScoreboardBadge(input.homeClubLogoDataUrl) ?? null;
  if (input.awayClubLogoDataUrl !== undefined) match.awayClubLogoDataUrl = normalizeScoreboardBadge(input.awayClubLogoDataUrl) ?? null;
  if (input.competitionId !== undefined) match.competitionId = normalizeOptionalText(input.competitionId);
  if (input.firstHalfStartSeconds !== undefined) match.firstHalfStartSeconds = input.firstHalfStartSeconds;
  if (input.firstHalfEndSeconds !== undefined) match.firstHalfEndSeconds = input.firstHalfEndSeconds;
  if (input.secondHalfStartSeconds !== undefined) match.secondHalfStartSeconds = input.secondHalfStartSeconds;
  if (input.secondHalfEndSeconds !== undefined) match.secondHalfEndSeconds = input.secondHalfEndSeconds;
  match.updatedAt = now();

  return match;
}

export async function createMatchScoreEvent(
  matchId: string,
  input: { timeSeconds: number; homeScore: number; awayScore: number; homeRedCards?: number; awayRedCards?: number },
): Promise<MatchScoreEventRecord> {
  const timeSeconds = Math.max(0, Math.round(Number(input.timeSeconds) * 10) / 10);
  const homeScore = Math.max(0, Math.floor(Number(input.homeScore)));
  const awayScore = Math.max(0, Math.floor(Number(input.awayScore)));
  const homeRedCards = Math.max(0, Math.floor(Number(input.homeRedCards ?? 0)));
  const awayRedCards = Math.max(0, Math.floor(Number(input.awayRedCards ?? 0)));
  if (![timeSeconds, homeScore, awayScore, homeRedCards, awayRedCards].every(Number.isFinite)) throw new Error("Invalid score, red cards or video time.");

  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const match = await prisma.match.findFirst({ where: { id: matchId, ownerId }, select: { id: true } });
    if (!match) throw new Error("Match not found.");
    return mapScoreEvent(await prisma.matchScoreEvent.create({ data: { matchId, timeSeconds, homeScore, awayScore, homeRedCards, awayRedCards } }));
  }

  const store = getMemoryStore();
  if (!store.matches.some((match) => match.id === matchId)) throw new Error("Match not found.");
  const createdAt = now();
  const event: MatchScoreEventRecord = { id: id(), matchId, timeSeconds, homeScore, awayScore, homeRedCards, awayRedCards, createdAt, updatedAt: createdAt };
  store.scoreEvents.push(event);
  return event;
}

export async function deleteMatchScoreEvent(matchId: string, eventId: string) {
  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const event = await prisma.matchScoreEvent.findFirst({ where: { id: eventId, matchId, match: { ownerId } }, select: { id: true } });
    if (!event) throw new Error("Score change not found.");
    await prisma.matchScoreEvent.delete({ where: { id: event.id } });
    return;
  }

  const store = getMemoryStore();
  const index = store.scoreEvents.findIndex((event) => event.id === eventId && event.matchId === matchId);
  if (index < 0) throw new Error("Score change not found.");
  store.scoreEvents.splice(index, 1);
}

export async function deleteMatch(matchId: string) {
  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const match = await prisma.match.findFirst({ where: { id: matchId, ownerId }, include: { videos: true } });
    if (!match) throw new Error("Match not found.");
    const account = match.videos.some((video) => video.mediaAssetId)
      ? await prisma.user.findUnique({ where: { id: ownerId } })
      : null;
    const shared = account ? await ensureMediaWorkspace(account) : null;
    for (const video of match.videos) {
      if (video.mediaAssetId && shared) {
        const asset = await mediaPrisma.mediaAsset.findFirst({ where: { id: video.mediaAssetId, mediaWorkspaceId: shared.mediaWorkspace.id } });
        if (asset?.storageStatus === "UPLOADING" && asset.uploadId) {
          await abortMediaMultipartUpload(asset.storageKey, asset.uploadId).catch(() => undefined);
          await mediaPrisma.mediaAsset.update({ where: { id: asset.id }, data: { storageStatus: "FAILED", uploadId: null } }).catch(() => undefined);
        }
        await removeMediaReference(shared.appId, video.id);
      } else {
        if (video.storageKey && video.uploadId) await abortMultipartUpload(video.storageKey, video.uploadId).catch(() => undefined);
        if (video.storageKey) await deleteR2Object(video.storageKey);
      }
    }
    await prisma.match.delete({ where: { id: match.id } });
    return;
  }

  const store = getMemoryStore();
  store.matches = store.matches.filter((match) => match.id !== matchId);
  store.matchAnalyses = store.matchAnalyses.filter((analysis) => analysis.matchId !== matchId);
  store.videos = store.videos.filter((video) => video.matchId !== matchId);
  const deletedMomentIds = store.moments.filter((moment) => moment.matchId === matchId).map((moment) => moment.id);
  store.moments = store.moments.filter((moment) => moment.matchId !== matchId);
  store.subMoments = store.subMoments.filter((subMoment) => !deletedMomentIds.includes(subMoment.momentId));
}

export async function upsertVideoMetadata(matchId: string, input: VideoMetadataInput): Promise<VideoRecord> {
  const lastModified = input.lastModified ? normalizeDateInput(input.lastModified) : null;

  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    await ensureDatabaseDefaults(ownerId);
    const ownedMatch = await prisma.match.findFirst({ where: { id: matchId, ownerId }, select: { id: true } });
    if (!ownedMatch) throw new Error("Match not found.");
    const existing = await prisma.video.findFirst({
      where: { matchId },
      orderBy: { updatedAt: "desc" },
    });

    const data = {
      fileName: input.fileName,
      fileSize: BigInt(input.fileSize),
      durationSeconds: input.durationSeconds,
      mimeType: input.mimeType,
      lastModified,
      storageType: "local",
      storageKey: null,
      storageStatus: "LOCAL" as const,
      uploadId: null,
      etag: null,
      uploadedAt: null,
      mediaAssetId: null,
    };

    if (existing?.mediaAssetId && process.env.MEDIA_LIBRARY_APP_ID) {
      await removeMediaReference(process.env.MEDIA_LIBRARY_APP_ID, existing.id);
    }

    const video = existing
      ? await prisma.video.update({ where: { id: existing.id }, data })
      : await prisma.video.create({ data: { ...data, matchId } });

    return mapVideo(video);
  }

  const store = getMemoryStore();
  const existing = store.videos.find((video) => video.matchId === matchId);
  const timestamp = now();

  if (existing) {
    existing.fileName = input.fileName;
    existing.fileSize = input.fileSize;
    existing.durationSeconds = input.durationSeconds;
    existing.mimeType = input.mimeType;
    existing.lastModified = lastModified?.toISOString() ?? null;
    existing.updatedAt = timestamp;
    return existing;
  }

  const video: VideoRecord = {
    id: id(),
    matchId,
    fileName: input.fileName,
    fileSize: input.fileSize,
    durationSeconds: input.durationSeconds,
    mimeType: input.mimeType,
    lastModified: lastModified?.toISOString() ?? null,
    storageType: "local",
    storageStatus: "LOCAL",
    uploadedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  store.videos.push(video);
  return video;
}

export async function createMoment(input: CreateMomentInput): Promise<MomentRecord> {
  const start = Math.max(0, input.startTimeSeconds);
  const end = Math.max(start, input.endTimeSeconds);

  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const [ownedMatch, ownedType] = await Promise.all([
      prisma.match.findFirst({ where: { id: input.matchId, ownerId }, select: { id: true } }),
      prisma.momentType.findFirst({ where: { id: input.momentTypeId, ownerId }, select: { id: true } }),
    ]);
    if (!ownedMatch || !ownedType) throw new Error("Match or moment type not found.");
    if (input.videoId) {
      const ownedVideo = await prisma.video.findFirst({ where: { id: input.videoId, matchId: input.matchId, match: { ownerId } }, select: { id: true } });
      if (!ownedVideo) throw new Error("Video not found.");
    }
    const lastMoment = await prisma.moment.findFirst({ where: { matchId: input.matchId, momentTypeId: input.momentTypeId }, orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
    const moment = await prisma.moment.create({
      data: {
        matchId: input.matchId,
        videoId: input.videoId ?? null,
        momentTypeId: input.momentTypeId,
        startTimeSeconds: start,
        endTimeSeconds: end,
        durationSeconds: momentDuration(start, end),
        sortOrder: input.sortOrder ?? (lastMoment?.sortOrder ?? -1) + 1,
        notes: normalizeOptionalText(input.notes),
        outcome: input.outcome ?? null,
      },
      include: {
        momentType: true,
        subMoments: { include: { subMomentType: true } },
      },
    });
    return mapMoment(moment);
  }

  const store = getMemoryStore();
  const momentType = store.momentTypes.find((type) => type.id === input.momentTypeId);
  if (!momentType) {
    throw new Error("Moment type not found.");
  }

  const timestamp = now();
  const lastSortOrder = Math.max(-1, ...store.moments.filter((item) => item.matchId === input.matchId && item.momentTypeId === input.momentTypeId).map((item) => item.sortOrder));
  const moment: MemoryMoment = {
    id: id(),
    matchId: input.matchId,
    videoId: input.videoId ?? null,
    momentTypeId: input.momentTypeId,
    startTimeSeconds: start,
    endTimeSeconds: end,
    durationSeconds: momentDuration(start, end),
    sortOrder: input.sortOrder ?? lastSortOrder + 1,
    notes: normalizeOptionalText(input.notes),
    outcome: input.outcome ?? null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  store.moments.push(moment);
  return hydrateMemoryMoment(store, moment);
}

export async function updateMoment(momentId: string, input: UpdateMomentInput): Promise<MomentRecord> {
  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const current = await prisma.moment.findFirst({ where: { id: momentId, match: { ownerId } } });
    if (!current) {
      throw new Error("Moment not found.");
    }
    if (input.momentTypeId) {
      const ownedType = await prisma.momentType.findFirst({ where: { id: input.momentTypeId, ownerId }, select: { id: true } });
      if (!ownedType) throw new Error("Moment type not found.");
    }
    if (input.videoId) {
      const ownedVideo = await prisma.video.findFirst({ where: { id: input.videoId, match: { ownerId } }, select: { id: true } });
      if (!ownedVideo) throw new Error("Video not found.");
    }

    const start = input.startTimeSeconds ?? current.startTimeSeconds;
    const end = Math.max(start, input.endTimeSeconds ?? current.endTimeSeconds);
    if (input.sortOrder !== undefined && !Number.isFinite(input.sortOrder)) {
      throw new Error("The moment position is invalid.");
    }
    const moment = await prisma.moment.update({
      where: { id: momentId },
      data: {
        ...(input.videoId !== undefined ? { videoId: input.videoId } : {}),
        ...(input.momentTypeId !== undefined ? { momentTypeId: input.momentTypeId } : {}),
        startTimeSeconds: start,
        endTimeSeconds: end,
        durationSeconds: momentDuration(start, end),
        ...(input.sortOrder !== undefined ? { sortOrder: Math.max(0, Math.trunc(input.sortOrder)) } : {}),
        ...(input.notes !== undefined ? { notes: normalizeOptionalText(input.notes) } : {}),
        ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
      },
      include: {
        momentType: true,
        subMoments: { include: { subMomentType: true }, orderBy: { createdAt: "asc" } },
      },
    });
    return mapMoment(moment);
  }

  const store = getMemoryStore();
  const moment = store.moments.find((item) => item.id === momentId);
  if (!moment) {
    throw new Error("Moment not found.");
  }

  if (input.videoId !== undefined) {
    moment.videoId = input.videoId;
  }
  if (input.momentTypeId !== undefined) {
    moment.momentTypeId = input.momentTypeId;
  }
  if (input.outcome !== undefined) {
    moment.outcome = input.outcome;
  }
  if (input.startTimeSeconds !== undefined) {
    moment.startTimeSeconds = Math.max(0, input.startTimeSeconds);
  }
  if (input.endTimeSeconds !== undefined) {
    moment.endTimeSeconds = Math.max(moment.startTimeSeconds, input.endTimeSeconds);
  }
  if (input.sortOrder !== undefined) {
    if (!Number.isFinite(input.sortOrder)) throw new Error("The moment position is invalid.");
    moment.sortOrder = Math.max(0, Math.trunc(input.sortOrder));
  }
  moment.durationSeconds = momentDuration(moment.startTimeSeconds, moment.endTimeSeconds);
  if (input.notes !== undefined) {
    moment.notes = normalizeOptionalText(input.notes);
  }
  moment.updatedAt = now();

  return hydrateMemoryMoment(store, moment);
}

export async function deleteMoment(momentId: string) {
  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const owned = await prisma.moment.findFirst({ where: { id: momentId, match: { ownerId } }, select: { id: true } });
    if (!owned) throw new Error("Moment not found.");
    await prisma.moment.delete({ where: { id: momentId } });
    return;
  }

  const store = getMemoryStore();
  store.moments = store.moments.filter((moment) => moment.id !== momentId);
  store.subMoments = store.subMoments.filter((subMoment) => subMoment.momentId !== momentId);
}

export async function reorderMoments(momentIds: string[]) {
  const uniqueIds = [...new Set(momentIds)];
  if (uniqueIds.length !== momentIds.length || uniqueIds.length === 0) throw new Error("Invalid clip order.");
  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const moments = await prisma.moment.findMany({ where: { id: { in: uniqueIds }, match: { ownerId } }, select: { id: true, matchId: true, momentTypeId: true } });
    if (moments.length !== uniqueIds.length || new Set(moments.map((moment) => moment.matchId)).size !== 1 || new Set(moments.map((moment) => moment.momentTypeId)).size !== 1) throw new Error("The clips must belong to the same moment group.");
    await prisma.$transaction(uniqueIds.map((id, sortOrder) => prisma.moment.update({ where: { id }, data: { sortOrder } })));
    return;
  }
  const store = getMemoryStore();
  const moments = uniqueIds.map((id) => store.moments.find((moment) => moment.id === id));
  if (moments.some((moment) => !moment) || new Set(moments.map((moment) => moment?.matchId)).size !== 1 || new Set(moments.map((moment) => moment?.momentTypeId)).size !== 1) throw new Error("The clips must belong to the same moment group.");
  uniqueIds.forEach((id, sortOrder) => { const moment = store.moments.find((item) => item.id === id); if (moment) { moment.sortOrder = sortOrder; moment.updatedAt = now(); } });
}

export async function createSubMoment(input: CreateSubMomentInput): Promise<SubMomentRecord> {
  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const [ownedMoment, ownedType] = await Promise.all([
      prisma.moment.findFirst({ where: { id: input.momentId, match: { ownerId } }, select: { id: true } }),
      prisma.subMomentType.findFirst({ where: { id: input.subMomentTypeId, ownerId }, select: { id: true } }),
    ]);
    if (!ownedMoment || !ownedType) throw new Error("Moment or submoment type not found.");
    const subMoment = await prisma.subMoment.create({
      data: {
        momentId: input.momentId,
        perspective: input.perspective === "team" ? "team" : "opponent",
        subMomentTypeId: input.subMomentTypeId,
        timeSeconds: input.timeSeconds ?? null,
        fieldX: input.fieldX ?? null,
        fieldY: input.fieldY ?? null,
        goalX: input.goalX ?? null,
        goalY: input.goalY ?? null,
        notes: normalizeOptionalText(input.notes),
        outcome: input.outcome ?? null,
      },
      include: { subMomentType: true },
    });
    return mapSubMoment(subMoment);
  }

  const store = getMemoryStore();
  const subMomentType = store.subMomentTypes.find((type) => type.id === input.subMomentTypeId);
  if (!subMomentType) {
    throw new Error("Submoment type not found.");
  }

  const timestamp = now();
  const subMoment: MemorySubMoment = {
    id: id(),
    momentId: input.momentId,
    perspective: input.perspective === "team" ? "team" : "opponent",
    subMomentTypeId: input.subMomentTypeId,
    timeSeconds: input.timeSeconds ?? null,
    fieldX: input.fieldX ?? null,
    fieldY: input.fieldY ?? null,
    goalX: input.goalX ?? null,
    goalY: input.goalY ?? null,
    notes: normalizeOptionalText(input.notes),
    outcome: input.outcome ?? null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  store.subMoments.push(subMoment);
  return hydrateMemorySubMoment(store, subMoment);
}

export async function updateSubMoment(subMomentId: string, input: UpdateSubMomentInput): Promise<SubMomentRecord> {
  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const owned = await prisma.subMoment.findFirst({ where: { id: subMomentId, moment: { match: { ownerId } } }, select: { id: true } });
    if (!owned) throw new Error("Submoment not found.");
    if (input.subMomentTypeId) {
      const ownedType = await prisma.subMomentType.findFirst({ where: { id: input.subMomentTypeId, ownerId }, select: { id: true } });
      if (!ownedType) throw new Error("Submoment type not found.");
    }
    const subMoment = await prisma.subMoment.update({
      where: { id: subMomentId },
      data: {
        ...(input.subMomentTypeId !== undefined ? { subMomentTypeId: input.subMomentTypeId } : {}),
        ...(input.timeSeconds !== undefined ? { timeSeconds: input.timeSeconds } : {}),
        ...(input.fieldX !== undefined ? { fieldX: input.fieldX } : {}),
        ...(input.fieldY !== undefined ? { fieldY: input.fieldY } : {}),
        ...(input.goalX !== undefined ? { goalX: input.goalX } : {}),
        ...(input.goalY !== undefined ? { goalY: input.goalY } : {}),
        ...(input.notes !== undefined ? { notes: normalizeOptionalText(input.notes) } : {}),
        ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
      },
      include: { subMomentType: true },
    });
    return mapSubMoment(subMoment);
  }

  const store = getMemoryStore();
  const subMoment = store.subMoments.find((item) => item.id === subMomentId);
  if (!subMoment) {
    throw new Error("Submoment not found.");
  }

  if (input.subMomentTypeId !== undefined) {
    subMoment.subMomentTypeId = input.subMomentTypeId;
  }
  if (input.timeSeconds !== undefined) {
    subMoment.timeSeconds = input.timeSeconds;
  }
  if (input.fieldX !== undefined) {
    subMoment.fieldX = input.fieldX;
  }
  if (input.fieldY !== undefined) {
    subMoment.fieldY = input.fieldY;
  }
  if (input.goalX !== undefined) {
    subMoment.goalX = input.goalX;
  }
  if (input.goalY !== undefined) {
    subMoment.goalY = input.goalY;
  }
  if (input.notes !== undefined) {
    subMoment.notes = normalizeOptionalText(input.notes);
  }
  if (input.outcome !== undefined) {
    subMoment.outcome = input.outcome;
  }
  subMoment.updatedAt = now();

  return hydrateMemorySubMoment(store, subMoment);
}

export async function deleteSubMoment(subMomentId: string) {
  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const owned = await prisma.subMoment.findFirst({ where: { id: subMomentId, moment: { match: { ownerId } } }, select: { id: true } });
    if (!owned) throw new Error("Submoment not found.");
    await prisma.subMoment.delete({ where: { id: subMomentId } });
    return;
  }

  const store = getMemoryStore();
  store.subMoments = store.subMoments.filter((subMoment) => subMoment.id !== subMomentId);
}

export async function updateShortcut(shortcutId: string, key: string): Promise<ShortcutSettingRecord> {
  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const shortcut = await prisma.shortcutSetting.update({
      where: { id: shortcutId, ownerId },
      data: { key },
    });
    return mapShortcut(shortcut);
  }

  const store = getMemoryStore();
  const shortcut = store.shortcuts.find((item) => item.id === shortcutId);
  if (!shortcut) {
    throw new Error("Shortcut not found.");
  }
  shortcut.key = key;
  shortcut.updatedAt = now();
  return shortcut;
}

export async function createMomentType(input: Pick<MomentTypeRecord, "name" | "code" | "color" | "defaultShortcut">) {
  const timestamp = now();
  const code = input.code.trim().toUpperCase();

  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const type = await prisma.momentType.create({
      data: {
        ownerId,
        name: input.name.trim(),
        code,
        color: input.color,
        defaultShortcut: input.defaultShortcut,
      },
    });
    await prisma.shortcutSetting.create({
      data: {
        ownerId,
        actionType: "moment.toggle",
        targetType: "momentType",
        targetId: type.id,
        key: input.defaultShortcut,
      },
    });
    return mapMomentType(type);
  }

  const store = getMemoryStore();
  const type: MomentTypeRecord = {
    id: id(),
    name: input.name.trim(),
    code,
    color: input.color,
    defaultShortcut: input.defaultShortcut,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  store.momentTypes.push(type);
  store.shortcuts.push({
    id: id(),
    actionType: "moment.toggle",
    targetType: "momentType",
    targetId: type.id,
    key: type.defaultShortcut,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  return type;
}

export async function updateMomentType(
  momentTypeId: string,
  input: Partial<Pick<MomentTypeRecord, "name" | "code" | "color" | "defaultShortcut">>,
) {
  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const type = await prisma.momentType.update({
      where: { id: momentTypeId, ownerId },
      data: {
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.code !== undefined ? { code: input.code.trim().toUpperCase() } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
        ...(input.defaultShortcut !== undefined ? { defaultShortcut: input.defaultShortcut } : {}),
      },
    });

    if (input.defaultShortcut !== undefined) {
      await prisma.shortcutSetting.updateMany({
        where: { ownerId, actionType: "moment.toggle", targetType: "momentType", targetId: momentTypeId },
        data: { key: input.defaultShortcut },
      });
    }

    return mapMomentType(type);
  }

  const store = getMemoryStore();
  const type = store.momentTypes.find((item) => item.id === momentTypeId);
  if (!type) {
    throw new Error("Moment type not found.");
  }
  if (input.name !== undefined) {
    type.name = input.name.trim();
  }
  if (input.code !== undefined) {
    type.code = input.code.trim().toUpperCase();
  }
  if (input.color !== undefined) {
    type.color = input.color;
  }
  if (input.defaultShortcut !== undefined) {
    type.defaultShortcut = input.defaultShortcut;
    const shortcut = store.shortcuts.find(
      (item) => item.actionType === "moment.toggle" && item.targetType === "momentType" && item.targetId === momentTypeId,
    );
    if (shortcut) {
      shortcut.key = input.defaultShortcut;
      shortcut.updatedAt = now();
    }
  }
  type.updatedAt = now();
  return type;
}

export async function deleteMomentType(momentTypeId: string) {
  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const owned = await prisma.momentType.findFirst({ where: { id: momentTypeId, ownerId }, select: { id: true } });
    if (!owned) throw new Error("Moment type not found.");
    const count = await prisma.moment.count({ where: { momentTypeId, match: { ownerId } } });
    if (count > 0) {
      throw new Error("Cannot delete a type with associated moments.");
    }
    await prisma.shortcutSetting.deleteMany({ where: { ownerId, targetType: "momentType", targetId: momentTypeId } });
    await prisma.momentType.delete({ where: { id: momentTypeId } });
    return;
  }

  const store = getMemoryStore();
  if (store.moments.some((moment) => moment.momentTypeId === momentTypeId)) {
    throw new Error("Cannot delete a type with associated moments.");
  }
  store.momentTypes = store.momentTypes.filter((type) => type.id !== momentTypeId);
  store.shortcuts = store.shortcuts.filter((shortcut) => shortcut.targetId !== momentTypeId);
}

export async function createSubMomentType(
  input: Pick<SubMomentTypeRecord, "name" | "code">,
) {
  const timestamp = now();
  const name = input.name.trim();
  const code = input.code.trim().toUpperCase();

  if (!name || !code) {
    throw new Error("The submoment name and code are required.");
  }

  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const duplicate = await prisma.subMomentType.findFirst({ where: { ownerId, code }, select: { id: true } });
    if (duplicate) {
      throw new Error("A submoment with this code already exists.");
    }
    const groupPrefix = `${code.split("_")[0]}_`;
    const lastType = await prisma.subMomentType.findFirst({ where: { ownerId, code: { startsWith: groupPrefix } }, orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
    const type = await prisma.subMomentType.create({
      data: {
        ownerId,
        name,
        code,
        sortOrder: (lastType?.sortOrder ?? -1) + 1,
        requiresFieldLocation: false,
        requiresGoalLocation: false,
      },
    });
    return mapSubMomentType(type);
  }

  const store = getMemoryStore();
  if (store.subMomentTypes.some((type) => type.code.toUpperCase() === code)) {
    throw new Error("A submoment with this code already exists.");
  }
  const type: SubMomentTypeRecord = {
    id: id(),
    name,
    code,
    sortOrder: Math.max(-1, ...store.subMomentTypes.filter((item) => item.code.split("_")[0] === code.split("_")[0]).map((item) => item.sortOrder)) + 1,
    requiresFieldLocation: false,
    requiresGoalLocation: false,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  store.subMomentTypes.push(type);
  return type;
}

export async function updateSubMomentType(
  subMomentTypeId: string,
  input: Partial<Pick<SubMomentTypeRecord, "name" | "code" | "sortOrder">>,
) {
  const name = input.name?.trim();
  const code = input.code?.trim().toUpperCase();
  if (input.name !== undefined && !name) {
    throw new Error("The submoment name is required.");
  }
  if (input.code !== undefined && !code) {
    throw new Error("The submoment code is required.");
  }
  if (input.sortOrder !== undefined && !Number.isFinite(input.sortOrder)) {
    throw new Error("The submoment position is invalid.");
  }
  const sortOrder = input.sortOrder === undefined ? undefined : Math.max(0, Math.trunc(input.sortOrder));
  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    if (code) {
      const duplicate = await prisma.subMomentType.findFirst({ where: { ownerId, code, id: { not: subMomentTypeId } }, select: { id: true } });
      if (duplicate) {
        throw new Error("A submoment with this code already exists.");
      }
    }
    const type = await prisma.subMomentType.update({
      where: { id: subMomentTypeId, ownerId },
      data: {
        ...(name !== undefined ? { name } : {}),
        ...(code !== undefined ? { code } : {}),
        ...(sortOrder !== undefined ? { sortOrder } : {}),
      },
    });
    return mapSubMomentType(type);
  }

  const store = getMemoryStore();
  const type = store.subMomentTypes.find((item) => item.id === subMomentTypeId);
  if (!type) {
    throw new Error("Submoment type not found.");
  }
  if (code && store.subMomentTypes.some((item) => item.id !== subMomentTypeId && item.code.toUpperCase() === code)) {
    throw new Error("A submoment with this code already exists.");
  }
  if (name !== undefined) {
    type.name = name;
  }
  if (code !== undefined) {
    type.code = code;
  }
  if (sortOrder !== undefined) {
    type.sortOrder = sortOrder;
  }
  type.updatedAt = now();
  return type;
}

export async function reorderSubMomentTypes(subMomentTypeIds: string[]) {
  const ids = [...new Set(subMomentTypeIds)];
  if (ids.length !== subMomentTypeIds.length || ids.length === 0) throw new Error("Invalid submoment order.");
  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const records = await prisma.subMomentType.findMany({ where: { id: { in: ids }, ownerId }, select: { id: true, code: true } });
    if (records.length !== ids.length) throw new Error("One or more submoments were not found.");
    const groups = new Set(records.map((record) => record.code.split("_")[0]));
    if (groups.size !== 1) throw new Error("Only submoments in the same group can be reordered.");
    await prisma.$transaction(ids.map((id, sortOrder) => prisma.subMomentType.update({ where: { id, ownerId }, data: { sortOrder } })));
    return;
  }
  const store = getMemoryStore();
  const records = ids.map((id) => store.subMomentTypes.find((type) => type.id === id));
  if (records.some((record) => !record)) throw new Error("One or more submoments were not found.");
  const groups = new Set(records.map((record) => record!.code.split("_")[0]));
  if (groups.size !== 1) throw new Error("Only submoments in the same group can be reordered.");
  ids.forEach((id, sortOrder) => { const record = store.subMomentTypes.find((type) => type.id === id); if (record) { record.sortOrder = sortOrder; record.updatedAt = now(); } });
}

export async function deleteSubMomentType(subMomentTypeId: string) {
  if (shouldUseDatabase()) {
    const ownerId = await requireCurrentUserId();
    const owned = await prisma.subMomentType.findFirst({ where: { id: subMomentTypeId, ownerId }, select: { id: true } });
    if (!owned) throw new Error("Submoment type not found.");
    const count = await prisma.subMoment.count({ where: { subMomentTypeId, moment: { match: { ownerId } } } });
    if (count > 0) {
      throw new Error("Cannot delete a type with associated submoments.");
    }
    await prisma.subMomentType.delete({ where: { id: subMomentTypeId } });
    return;
  }

  const store = getMemoryStore();
  if (store.subMoments.some((subMoment) => subMoment.subMomentTypeId === subMomentTypeId)) {
    throw new Error("Cannot delete a type with associated submoments.");
  }
  store.subMomentTypes = store.subMomentTypes.filter((type) => type.id !== subMomentTypeId);
}
