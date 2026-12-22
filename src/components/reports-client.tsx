"use client";

import JSZip from "jszip";
import { useEffect, useMemo, useRef, useState } from "react";
import { Archive, CheckSquare, ChevronsRight, Download, FileVideo, Link2, ListVideo, Loader2, Pause, Pencil, Play, RotateCcw, Square, Trash2, X } from "lucide-react";
import { BroadcastScoreboard } from "@/components/broadcast-scoreboard";
import { MomentEditDialog } from "@/components/moment-edit-dialog";
import { SubmomentEditDialog } from "@/components/submoment-edit-dialog";
import { OutcomeButtons } from "@/components/outcome-buttons";
import { Badge, Button, FieldLabel, Panel, Select, TextInput } from "@/components/ui";
import { useVideoKeyboardSeek, VideoFullscreenButton } from "@/components/video-controls";
import { useSoundPreference, VideoAudioToggle } from "@/components/video-audio-toggle";
import type { MatchAnalysisRecord, MatchDetail, MatchSummary, MomentRecord, SettingsPayload, SubMomentRecord, UpdateMomentInput, UpdateSubMomentInput } from "@/lib/domain";
import { canonicalOutcome, displayMoment, shortcutSourceTypeId } from "@/lib/analysis-perspective";
import { type ExportDirectory, isExportPickerCancellation, pickExportDirectory, pickExportVideoFile, writeBlobToDirectory } from "@/lib/export-directory";
import { apiFetch } from "@/lib/http";
import { getRememberedMatchVideo, rememberMatchVideo } from "@/lib/local-video-store";
import { getRemoteVideoDownloadUrl, getRemoteVideoUrl } from "@/lib/remote-video-store";
import { SmartVideoExportSession } from "@/lib/smart-video-export";
import { getSubMomentTypesForMoment } from "@/lib/taxonomy";
import { formatPreciseTime } from "@/lib/time";
import { downloadBlob, exportQualityOptions, type ExportQuality } from "@/lib/video-export";
import { useLanguage, type Locale } from "@/components/language-provider";

type ReportAnalysis = { match: MatchSummary; analysis: MatchAnalysisRecord };
type ReportClip = { match: MatchDetail; moment: MomentRecord; analysis: MatchAnalysisRecord };
type PlayingClip = { index: number; url: string; autoplay: boolean };
type PendingOperation = "play" | "export";

export function ReportsClient() {
  const { locale } = useLanguage();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const playingUrlRef = useRef<string | null>(null);
  const advancingRef = useRef(false);
  const sessionFilesRef = useRef(new Map<string, File>());
  const pendingExportDirectoryRef = useRef<ExportDirectory | null>(null);
  const exportRequestActiveRef = useRef(false);
  const [matches, setMatches] = useState<MatchSummary[]>([]);
  const [details, setDetails] = useState<MatchDetail[]>([]);
  const detailsRef = useRef(details);
  detailsRef.current = details;
  const [settings, setSettings] = useState<SettingsPayload | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [teamFilter, setTeamFilter] = useState("");
  const [momentTypeId, setMomentTypeId] = useState("");
  const [subMomentTypeId, setSubMomentTypeId] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [playing, setPlaying] = useState<PlayingClip | null>(null);
  const [continuous, setContinuous] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportStatus, setExportStatus] = useState("");
  const [exportQuality, setExportQuality] = useState<ExportQuality>("high");
  const [includeScoreboard, setIncludeScoreboard] = useState(true);
  const [pendingOperation, setPendingOperation] = useState<PendingOperation | null>(null);
  const [missingVideos, setMissingVideos] = useState<MatchDetail[]>([]);
  const [checkingVideos, setCheckingVideos] = useState(false);
  const [videoPreparationError, setVideoPreparationError] = useState<string | null>(null);
  const [editingClip, setEditingClip] = useState<ReportClip | null>(null);
  const [editingSubmoment, setEditingSubmoment] = useState<{ clip: ReportClip; submoment: SubMomentRecord } | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [videoDuration, setVideoDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [selectedClipIds, setSelectedClipIds] = useState<string[]>([]);
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [creatingLinkId, setCreatingLinkId] = useState<string | null>(null);
  const { soundEnabled, setSoundEnabled } = useSoundPreference();

  const analyses = useMemo<ReportAnalysis[]>(
    () => matches.flatMap((match) => match.analyses.map((analysis) => ({ match, analysis }))),
    [matches],
  );
  const dateFilteredAnalyses = useMemo(
    () => analyses.filter(({ match }) => isMatchInDateRange(match.matchDate, startDate, endDate)).sort((a, b) => compareMatchDates(a.match, b.match)),
    [analyses, endDate, startDate],
  );
  const selectedAnalyses = useMemo(
    () => dateFilteredAnalyses.filter(({ analysis }) => selectedIds.includes(analysis.id)),
    [dateFilteredAnalyses, selectedIds],
  );
  const selectedMatchIds = useMemo(
    () => [...new Set(selectedAnalyses.map(({ match }) => match.id))],
    [selectedAnalyses],
  );

  useEffect(() => {
    Promise.all([apiFetch<MatchSummary[]>("/api/matches?view=summary"), apiFetch<SettingsPayload>("/api/settings")])
      .then(([matchRows, settingsData]) => { setMatches(matchRows); setSettings(settingsData); })
      .catch((error: Error) => setNotice(error.message)).finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (selectedMatchIds.length === 0) { setDetails([]); setLoadingDetails(false); return; }
    const alreadyLoaded = new Set(detailsRef.current.map((match) => match.id));
    const missingIds = selectedMatchIds.filter((id) => !alreadyLoaded.has(id));
    if (missingIds.length === 0) {
      setDetails((current) => current.filter((match) => selectedMatchIds.includes(match.id)));
      setLoadingDetails(false);
      return;
    }
    setLoadingDetails(true);
    Promise.all(missingIds.map((id) => apiFetch<MatchDetail>(`/api/matches/${id}`)))
      .then((rows) => { if (!cancelled) setDetails((current) => [...current.filter((match) => selectedMatchIds.includes(match.id)), ...rows]); })
      .catch((error: Error) => { if (!cancelled) setNotice(error.message); })
      .finally(() => { if (!cancelled) setLoadingDetails(false); });
    return () => { cancelled = true; };
  }, [selectedMatchIds]);

  useEffect(() => () => { if (playingUrlRef.current?.startsWith("blob:")) URL.revokeObjectURL(playingUrlRef.current); }, []);

  const teamNames = useMemo(() => [...new Set(analyses.map(({ analysis }) => analysis.analysedTeamName))].sort((a, b) => a.localeCompare(b)), [analyses]);
  const visibleMatches = useMemo(() => dateFilteredAnalyses.filter(({ analysis }) => !teamFilter || analysis.analysedTeamName === teamFilter), [dateFilteredAnalyses, teamFilter]);
  const selectedMomentType = settings?.momentTypes.find((type) => type.id === momentTypeId) || null;
  const availableSubmomentTypes = useMemo(() => getSubMomentTypesForMoment(settings?.subMomentTypes || [], selectedMomentType), [selectedMomentType, settings?.subMomentTypes]);
  const clips = useMemo<ReportClip[]>(() => {
    if (!settings) return [];
    const detailById = new Map(details.map((match) => [match.id, match]));
    return selectedAnalyses.flatMap(({ match: summary, analysis }) => {
      const match = detailById.get(summary.id);
      if (!match) return [];
      return match.moments
        .map((moment) => displayMoment(moment, settings.momentTypes, analysis.perspective))
        .filter((moment) => !momentTypeId || moment.momentTypeId === momentTypeId)
        .filter((moment) => !subMomentTypeId || moment.subMoments.some((sub) => sub.subMomentTypeId === subMomentTypeId))
        .map((moment) => ({ match, moment, analysis }));
    }).sort((a, b) => compareMatchDates(a.match, b.match) || a.moment.startTimeSeconds - b.moment.startTimeSeconds);
  }, [details, momentTypeId, selectedAnalyses, settings, subMomentTypeId]);

  const clipIds = useMemo(() => clips.map(reportClipKey), [clips]);
  const selectedExportClips = useMemo(
    () => clips.filter((clip) => selectedClipIds.includes(reportClipKey(clip))),
    [clips, selectedClipIds],
  );
  const sortedVideoMatches = useMemo(
    () => [...details].sort(compareMatchDates),
    [details],
  );

  useEffect(() => {
    const visibleIds = new Set(clipIds);
    setSelectedClipIds((current) => current.filter((id) => visibleIds.has(id)));
  }, [clipIds]);

  function toggleMatch(id: string) { setSelectedIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]); }
  function toggleClip(id: string) { setSelectedClipIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]); }
  function changeMomentFilter(id: string) { setMomentTypeId(id); setSubMomentTypeId(""); stopPlayback(); }

  function stopPlayback() {
    videoRef.current?.pause(); setContinuous(false); setIsPlaying(false); advancingRef.current = false;
  }

  async function openClip(index: number, autoplay = true) {
    const clip = clips[index]; if (!clip) return;
    advancingRef.current = true;
    const remote = clip.match.video?.storageStatus === "READY" ? await getRemoteVideoUrl(clip.match.id, "reports").catch(() => null) : null;
    let url = remote?.url || null;
    if (!url) {
      const file = await getReportVideo(clip.match.id);
      if (file) url = URL.createObjectURL(file);
    }
    if (!url) { setNotice(`The video for “${clip.match.title}” is not available. Upload it from the analysis page first.`); setContinuous(false); advancingRef.current = false; return; }
    if (playingUrlRef.current?.startsWith("blob:")) URL.revokeObjectURL(playingUrlRef.current);
    playingUrlRef.current = url; setPlaying({ index, url, autoplay }); setNotice(null);
  }

  function clearReportPlayback() {
    stopPlayback();
    if (playingUrlRef.current?.startsWith("blob:")) URL.revokeObjectURL(playingUrlRef.current);
    playingUrlRef.current = null;
    setPlaying(null);
  }

  async function updateReportMoment(clip: ReportClip, input: UpdateMomentInput) {
    const canonicalInput: UpdateMomentInput = {
      ...input,
      ...(input.momentTypeId && settings ? { momentTypeId: shortcutSourceTypeId(input.momentTypeId, settings.momentTypes, clip.analysis.perspective) } : {}),
      ...(input.outcome !== undefined ? { outcome: canonicalOutcome(input.outcome, clip.analysis.perspective) } : {}),
    };
    const saved = await apiFetch<MomentRecord>(`/api/moments/${clip.moment.id}`, { method: "PATCH", body: JSON.stringify(canonicalInput) });
    setDetails((current) => current.map((match) => ({
      ...match,
      moments: match.moments.map((moment) => moment.id === saved.id ? saved : moment),
    })));
    setEditingClip(null);
    setNotice("Moment updated successfully.");
  }

  async function updateReportSubmoment(clip: ReportClip, id: string, input: UpdateSubMomentInput) {
    const saved = await apiFetch<SubMomentRecord>(`/api/submoments/${id}`, { method: "PATCH", body: JSON.stringify(input) });
    const currentClip = playing ? clips[playing.index] : undefined;
    const currentKey = currentClip ? reportClipKey(currentClip) : null;
    const visibleAfterSave = clips.filter((item) => {
      if (!subMomentTypeId || item.moment.id !== clip.moment.id) return true;
      return item.moment.subMoments.some((sub) => (sub.id === saved.id ? saved.subMomentTypeId : sub.subMomentTypeId) === subMomentTypeId);
    });
    if (currentKey) {
      const newIndex = visibleAfterSave.findIndex((item) => reportClipKey(item) === currentKey);
      if (newIndex < 0) clearReportPlayback();
      else setPlaying((current) => current ? { ...current, index: newIndex } : null);
    }
    setDetails((current) => current.map((match) => match.id !== clip.match.id ? match : {
      ...match,
      moments: match.moments.map((moment) => moment.id !== clip.moment.id ? moment : {
        ...moment,
        subMoments: moment.subMoments.map((sub) => sub.id === saved.id ? saved : sub).sort((a, b) => (a.timeSeconds ?? 0) - (b.timeSeconds ?? 0)),
      }),
    }));
    setEditingSubmoment(null);
    setNotice("Submoment updated successfully.");
  }

  async function toggleReportOutcome(clip: ReportClip, outcome: "positive" | "negative") {
    try {
      await updateReportMoment(clip, { outcome: clip.moment.outcome === outcome ? null : outcome });
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not classify the moment.");
    }
  }

  async function deleteReportMoment(clip: ReportClip) {
    if (!window.confirm(`Delete ${clip.moment.momentType.name} from “${clip.match.title}” and its ${clip.moment.subMoments.length} submoment${clip.moment.subMoments.length === 1 ? "" : "s"}?`)) return;
    try {
      await apiFetch<void>(`/api/moments/${clip.moment.id}`, { method: "DELETE" });
      clearReportPlayback();
      setDetails((current) => current.map((match) => match.id === clip.match.id ? {
        ...match,
        momentCount: Math.max(0, match.momentCount - 1),
        moments: match.moments.filter((moment) => moment.id !== clip.moment.id),
      } : match));
      setMatches((current) => current.map((match) => match.id === clip.match.id ? {
        ...match,
        momentCount: Math.max(0, match.momentCount - 1),
      } : match));
      setEditingClip(null);
      setNotice("Moment deleted successfully.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not delete the moment.");
    }
  }

  function handleLoadedMetadata() {
    if (!playing) return; const video = videoRef.current; if (!video) return;
    const start = clips[playing.index]?.moment.startTimeSeconds || 0; setVideoDuration(video.duration); setCurrentTime(start); video.currentTime = start; video.playbackRate = playbackRate; advancingRef.current = false;
    if (playing.autoplay) void video.play();
  }

  function handleTimeUpdate() {
    if (!playing || advancingRef.current) return;
    const video = videoRef.current; const clip = clips[playing.index]; if (!video || !clip) return; setCurrentTime(video.currentTime); if (video.currentTime < clip.moment.endTimeSeconds - 0.04) return;
    if (continuous && playing.index < clips.length - 1) void openClip(playing.index + 1, true);
    else { video.pause(); video.currentTime = clip.moment.endTimeSeconds; setContinuous(false); }
  }

  function startPlayback() { if (clips.length === 0) return; setContinuous(true); void openClip(0, true); }

  async function getReportVideo(matchId: string) { return sessionFilesRef.current.get(matchId) || await getRememberedMatchVideo(matchId).catch(() => null); }

  function seekTo(seconds: number) { const video = videoRef.current; const clip = playing ? clips[playing.index] : null; if (!video || !clip) return; const end = Math.min(video.duration || clip.moment.endTimeSeconds, clip.moment.endTimeSeconds); const next = Math.max(clip.moment.startTimeSeconds, Math.min(end, seconds)); video.currentTime = next; setCurrentTime(next); }
  function changePlaybackRate(rate: number) { setPlaybackRate(rate); if (videoRef.current) videoRef.current.playbackRate = rate; }
  useVideoKeyboardSeek(videoRef, seekTo, Boolean(playing));

  async function downloadFullMatch(match: MatchDetail) {
    setExporting(true); setExportStatus(`Preparing ${match.title}…`); setNotice(null);
    let exportVideo: Awaited<ReturnType<typeof getReportExportSource>> = null;
    let session: SmartVideoExportSession | null = null;
    let writable: FileSystemWritableFileStream | null = null;
    try {
      const shouldIncludeScoreboard = includeScoreboard && match.scoreboardEnabled;
      writable = await pickExportVideoFile(`${safeName(match.title)}${shouldIncludeScoreboard ? "-scoreboard" : ""}.mp4`);
      exportVideo = await getReportExportSource(match);
      if (!exportVideo) throw new Error("This full match video is not available.");
      session = new SmartVideoExportSession(exportVideo.source);
      const exported = await session.exportFullMatch({ match, quality: exportQuality, includeAudio: soundEnabled, includeScoreboard: shouldIncludeScoreboard, onStatus: setExportStatus, writable });
      if (exported.blob) downloadBlob(exported.blob, exported.fileName);
      setNotice(`Full match exported ${shouldIncludeScoreboard ? "with scoreboard" : "without scoreboard"}${soundEnabled ? " and sound" : " and without sound"}.`);
    } catch (error) { await writable?.abort().catch(() => undefined); if (!isExportPickerCancellation(error)) setNotice(error instanceof Error ? error.message : "The full match video could not be exported."); }
    finally { session?.dispose(); exportVideo?.release(); setExporting(false); setExportStatus(""); }
  }

  async function copyFullMatchLink(match: MatchDetail) {
    if (match.video?.storageStatus !== "READY") { setNotice("This match must be available in the cloud before a link can be created."); return; }
    setCreatingLinkId(match.id);
    try {
      const remote = await getRemoteVideoDownloadUrl(match.id);
      await navigator.clipboard.writeText(remote.url);
      setNotice(`Download link copied. It remains valid until ${new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" }).format(new Date(remote.expiresAt))}.`);
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not create the download link."); }
    finally { setCreatingLinkId(null); }
  }

  async function getReportExportSource(match: MatchDetail) {
    const file = await getReportVideo(match.id);
    if (file) {
      const url = URL.createObjectURL(file);
      return { source: file as File | string, url, release: () => URL.revokeObjectURL(url) };
    }
    if (match.video?.storageStatus !== "READY") return null;
    const remote = await getRemoteVideoUrl(match.id, "reports").catch(() => null);
    return remote ? { source: remote.url as File | string, url: remote.url, release: () => undefined } : null;
  }

  async function requestOperation(operation: PendingOperation) {
    const operationClips = operation === "export" ? selectedExportClips : clips;
    if (operationClips.length === 0) return;
    if (operation === "play") {
      startPlayback();
      return;
    }
    if (exportRequestActiveRef.current) return;
    exportRequestActiveRef.current = true;
    setCheckingVideos(true);
    setExportStatus("Choose the destination folder...");
    let exportDirectory: ExportDirectory | null = null;
    try {
      exportDirectory = await pickExportDirectory();
      pendingExportDirectoryRef.current = exportDirectory;
      setExportStatus("Checking source videos...");
      setNotice(exportDirectory
        ? `Destination selected: ${exportDirectory.name}. Checking the source video...`
        : "Checking the source video before preparing the ZIP...");
    } catch (error) {
      exportRequestActiveRef.current = false;
      setCheckingVideos(false);
      setExportStatus("");
      if (isExportPickerCancellation(error)) return;
      setNotice(error instanceof Error ? error.message : "Could not open the destination folder.");
      return;
    }
    setVideoPreparationError(null);
    try {
      const requiredMatches = [...new Map(operationClips.map((clip) => [clip.match.id, clip.match])).values()];
      const availability = await Promise.all(requiredMatches.map(async (match) => ({
        match,
        available: match.video?.storageStatus === "READY" || Boolean(await getReportVideo(match.id)),
      })));
      const missing = availability.filter((item) => !item.available).map((item) => item.match);
      if (missing.length > 0) {
        setPendingOperation(operation);
        setMissingVideos(missing);
        setNotice(null);
        return;
      }
      await exportReport(exportDirectory);
    } catch (error) {
      pendingExportDirectoryRef.current = null;
      setNotice(error instanceof Error ? error.message : "Could not prepare the videos for export.");
    } finally {
      exportRequestActiveRef.current = false;
      setCheckingVideos(false);
      setExportStatus("");
    }
  }

  function fileMatchesGame(file: File, match: MatchDetail) {
    if (!match.video) return true;
    return file.name.toLocaleLowerCase() === match.video.fileName.toLocaleLowerCase() && file.size === match.video.fileSize;
  }

  async function addVideo(match: MatchDetail, file?: File) {
    if (!file) return;
    if (!fileMatchesGame(file, match)) { setVideoPreparationError(`“${file.name}” does not match the expected video for “${match.title}” (${match.video?.fileName || "unknown file"}).`); return; }
    sessionFilesRef.current.set(match.id, file);
    void rememberMatchVideo(match.id, file).catch(() => undefined);
    const remaining = missingVideos.filter((item) => item.id !== match.id);
    setMissingVideos(remaining); setVideoPreparationError(null);
    if (remaining.length === 0) completePendingOperation();
  }

  async function addSeveralVideos(files: FileList | null) {
    if (!files) return;
    const candidates = [...files]; const usedIndexes = new Set<number>(); const completedIds = new Set<string>();
    try {
      for (const match of missingVideos) {
        const candidateIndex = candidates.findIndex((candidate, index) => !usedIndexes.has(index) && fileMatchesGame(candidate, match));
        if (candidateIndex >= 0) { const file = candidates[candidateIndex]; sessionFilesRef.current.set(match.id, file); void rememberMatchVideo(match.id, file).catch(() => undefined); usedIndexes.add(candidateIndex); completedIds.add(match.id); }
      }
      const remaining = missingVideos.filter((match) => !completedIds.has(match.id));
      setMissingVideos(remaining);
      if (remaining.length === 0) completePendingOperation();
      else setVideoPreparationError(`${remaining.length} video${remaining.length === 1 ? " is" : "s are"} still missing. You can add them individually.`);
    } catch { setVideoPreparationError("Could not save all videos. Check the available browser storage."); }
  }

  function completePendingOperation() {
    const operation = pendingOperation; setPendingOperation(null); setMissingVideos([]);
    if (operation === "play") startPlayback();
    else if (operation === "export") void exportReport(pendingExportDirectoryRef.current);
  }

  async function exportReport(directory: ExportDirectory | null) {
    const exportClips = selectedExportClips;
    if (exportClips.length === 0) return;
    setExporting(true); setExportStatus("Starting export..."); stopPlayback(); setNotice(null);
    const zip = directory ? null : new JSZip();
    const missing = new Set<string>();
    const reportRoot = `Report-${selectedAnalyses.length}-analyses-${exportClips.length}-clips`;
    const indexRows: string[][] = [["match", "analysed_team", "moment", "start_seconds", "end_seconds", "submoments", "files"]];
    try {
      const byMatch = new Map<string, ReportClip[]>();
      for (const clip of exportClips) byMatch.set(clip.match.id, [...(byMatch.get(clip.match.id) || []), clip]);
      let completed = 0;
      for (const matchClips of byMatch.values()) {
        const match = matchClips[0].match;
        const exportVideo = await getReportExportSource(match);
        if (!exportVideo) { missing.add(match.title); continue; }
        const session = new SmartVideoExportSession(exportVideo.source);
        try {
          for (let index = 0; index < matchClips.length; index += 1) {
            const clip = matchClips[index]; completed += 1; setExportStatus(`Exporting ${completed} of ${exportClips.length}: ${clip.match.title}`);
            const exported = await session.exportMoment({
              sourceUrlFallback: exportVideo.url,
              match: { ...clip.match, title: `${clip.match.title} - ${clip.analysis.analysedTeamName}`, opponentName: clip.analysis.analysedTeamName },
              moment: clip.moment,
              quality: exportQuality,
              includeAudio: soundEnabled,
              includeScoreboard: includeScoreboard && clip.match.scoreboardEnabled,
              onStatus: (status) => setExportStatus(`${completed} of ${exportClips.length}: ${status}`),
            });
            const submomentFolders = subMomentTypeId
              ? [settings?.subMomentTypes.find((type) => type.id === subMomentTypeId)?.name || "Submoment"]
              : [...new Set(clip.moment.subMoments.map((sub) => sub.subMomentType.name))];
            if (submomentFolders.length === 0) submomentFolders.push("No submoment");

            const indexedFileName = `${String(completed).padStart(3, "0")}-${exported.fileName}`;
            const relativePaths = submomentFolders.map((submoment) =>
              `${safeName(clip.analysis.analysedTeamName)}/${safeName(clip.moment.momentType.name)}/${safeName(submoment)}/${indexedFileName}`,
            );
            for (let folderIndex = 0; folderIndex < relativePaths.length; folderIndex += 1) {
              const relativePath = relativePaths[folderIndex];
              if (relativePaths.length > 1) {
                setExportStatus(`${completed} of ${clips.length}: saving submoment copy ${folderIndex + 1} of ${relativePaths.length}`);
              }
              if (directory) await writeBlobToDirectory(directory, `${reportRoot}/${relativePath}`, exported.blob);
              else zip?.file(relativePath, exported.blob);
            }
            indexRows.push([
              clip.match.title,
              clip.analysis.analysedTeamName,
              clip.moment.momentType.name,
              String(clip.moment.startTimeSeconds),
              String(clip.moment.endTimeSeconds),
              submomentFolders.join(" | "),
              relativePaths.join(" | "),
            ]);
          }
        } finally { session.dispose(); exportVideo.release(); }
      }
      if (completed === 0) throw new Error("None of the selected videos are available in this browser.");
      const indexBlob = new Blob([toCsv(indexRows)], { type: "text/csv;charset=utf-8" });
      if (directory) {
        setExportStatus("Writing the report index...");
        await writeBlobToDirectory(directory, `${reportRoot}/report-index.csv`, indexBlob);
      } else if (zip) {
        setExportStatus("Preparing the ZIP...");
        zip.file("report-index.csv", indexBlob);
        const blob = await zip.generateAsync({ type: "blob", compression: "STORE" });
        downloadBlob(blob, `Report-${selectedAnalyses.length}-analyses-${completed}-clips.zip`);
      }
      setNotice(missing.size
        ? `Export complete. Missing videos: ${[...missing].join(", ")}.`
        : directory
          ? `${completed} clips exported successfully to ${directory.name}/${reportRoot}.`
          : `${completed} clips exported successfully.`);
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not export the report."); }
    finally { pendingExportDirectoryRef.current = null; setExporting(false); setExportStatus(""); }
  }

  const submomentTypes = editingSubmoment && settings ? getSubMomentTypesForMoment(settings.subMomentTypes, editingSubmoment.clip.moment.momentType) : [];
  const submomentDialog = editingSubmoment && settings ? <SubmomentEditDialog
    key={editingSubmoment.submoment.id}
    submoment={editingSubmoment.submoment}
    submomentTypes={submomentTypes.some((type) => type.id === editingSubmoment.submoment.subMomentTypeId) ? submomentTypes : [editingSubmoment.submoment.subMomentType, ...submomentTypes]}
    momentStart={editingSubmoment.clip.moment.startTimeSeconds}
    momentEnd={editingSubmoment.clip.moment.endTimeSeconds}
    currentTime={playing && clips[playing.index] && reportClipKey(clips[playing.index]) === reportClipKey(editingSubmoment.clip) ? currentTime : undefined}
    onSave={(id, input) => updateReportSubmoment(editingSubmoment.clip, id, input)}
    onClose={() => setEditingSubmoment(null)}
  /> : null;

  if (loading) return <div className="h-[70vh] animate-pulse rounded-lg bg-white/[.04]" />;
  return <div className="space-y-5">
    <header><p className="text-xs uppercase tracking-[.24em] text-cyan-200/80">Aggregated analysis</p><h1 className="mt-2 text-3xl font-semibold text-white">Match reports</h1><p className="mt-2 text-sm text-slate-400">Select matches, find clips, then play or export the results.</p></header>
    {notice && <div className="flex items-start justify-between gap-3 rounded-md border border-cyan-300/25 bg-cyan-300/10 p-3 text-sm text-cyan-100"><span>{notice}</span><button onClick={() => setNotice(null)}><X size={16} /></button></div>}
    {(exporting || checkingVideos) && <div className="flex items-center gap-3 rounded-md border border-cyan-300/25 bg-cyan-300/10 p-3 text-sm text-cyan-100"><Loader2 className="shrink-0 animate-spin" size={17} /><span>{exportStatus || (checkingVideos ? "Preparing export..." : "Exporting clips...")}</span></div>}
    <div className="grid gap-5 xl:grid-cols-[23rem_minmax(0,1fr)]">
      <Panel className="overflow-hidden"><div className="space-y-3 border-b border-white/10 p-4"><FieldLabel>Filter by analysed team</FieldLabel><Select value={teamFilter} onChange={(event) => setTeamFilter(event.target.value)}><option value="">All analysed teams</option>{teamNames.map((team) => <option key={team}>{team}</option>)}</Select><div className="grid grid-cols-2 gap-2"><label className="grid gap-1.5"><FieldLabel htmlFor="report-start-date">Start date</FieldLabel><TextInput id="report-start-date" type="date" value={startDate} max={endDate || undefined} onChange={(event) => { setStartDate(event.target.value); stopPlayback(); }} /></label><label className="grid gap-1.5"><FieldLabel htmlFor="report-end-date">End date</FieldLabel><TextInput id="report-end-date" type="date" value={endDate} min={startDate || undefined} onChange={(event) => { setEndDate(event.target.value); stopPlayback(); }} /></label></div><div className="flex flex-wrap gap-2"><Button size="sm" onClick={() => setSelectedIds([...new Set([...selectedIds, ...visibleMatches.map(({ analysis }) => analysis.id)])])}><CheckSquare size={14} />Select visible</Button><Button size="sm" variant="ghost" onClick={() => setSelectedIds([])}>Clear selection</Button><Button size="sm" variant="ghost" disabled={!startDate && !endDate} onClick={() => { setStartDate(""); setEndDate(""); stopPlayback(); }}>Clear dates</Button></div></div><div className="max-h-[42rem] overflow-y-auto">{visibleMatches.length === 0 ? <p className="p-4 text-sm text-slate-500">No matches in the selected date range.</p> : visibleMatches.map(({ match, analysis }) => { const checked = selectedIds.includes(analysis.id); return <button key={analysis.id} onClick={() => toggleMatch(analysis.id)} className={`flex w-full items-start gap-3 border-b border-white/[.06] p-3 text-left hover:bg-white/[.06] ${checked ? "bg-cyan-300/10" : ""}`}>{checked ? <CheckSquare className="mt-0.5 shrink-0 text-cyan-200" size={17} /> : <Square className="mt-0.5 shrink-0 text-slate-600" size={17} />}<span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium text-white">{match.title}</span><span className="mt-1 block truncate text-xs font-medium text-cyan-100">Analysing: {analysis.analysedTeamName}</span><span className="mt-1 block text-xs text-slate-500">{formatReportDate(match.matchDate, locale)} · {match.teamName} vs {match.opponentName} · {match.momentCount} moments</span></span></button>; })}</div></Panel>
      <div className="space-y-4">
        <Panel className="grid gap-4 p-4 md:grid-cols-4"><label className="grid gap-2"><FieldLabel>Moment</FieldLabel><Select value={momentTypeId} onChange={(event) => changeMomentFilter(event.target.value)}><option value="">All moments</option>{settings?.momentTypes.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}</Select></label><label className="grid gap-2"><FieldLabel>Submoment</FieldLabel><Select value={subMomentTypeId} disabled={!momentTypeId} onChange={(event) => { setSubMomentTypeId(event.target.value); stopPlayback(); }}><option value="">All submoments</option>{availableSubmomentTypes.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}</Select></label><label className="grid gap-2"><FieldLabel>Export quality</FieldLabel><Select value={exportQuality} onChange={(event) => setExportQuality(event.target.value as ExportQuality)}>{exportQualityOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</Select><span className="text-xs text-slate-500">{exportQualityOptions.find((option) => option.value === exportQuality)?.detail}</span></label><div className="grid content-start gap-2"><FieldLabel>Export options</FieldLabel><label className="flex cursor-pointer items-center gap-2 text-sm text-slate-200"><input type="checkbox" checked={includeScoreboard} onChange={(event) => setIncludeScoreboard(event.target.checked)} className="h-4 w-4 accent-cyan-300"/>Scoreboard when enabled for the match</label><label className="flex cursor-pointer items-center gap-2 text-sm text-slate-200"><input type="checkbox" checked={soundEnabled} onChange={(event) => setSoundEnabled(event.target.checked)} className="h-4 w-4 accent-cyan-300"/>Sound</label><span className="text-xs text-slate-500">Applied only to matches configured with a scoreboard.</span></div></Panel>
        <Panel className="flex flex-wrap items-center justify-between gap-3 p-4"><div><p className="font-medium text-white">{loadingDetails ? "Loading clips…" : `${clips.length} clips found`}</p><p className="text-xs text-slate-500">{selectedExportClips.length} clips selected for export · {selectedAnalyses.length} analyses selected</p></div><div className="flex flex-wrap gap-2"><Button size="sm" variant="secondary" disabled={clips.length === 0} onClick={() => setSelectedClipIds(clipIds)}><CheckSquare size={14} />Select all clips</Button><Button size="sm" variant="ghost" disabled={selectedExportClips.length === 0} onClick={() => setSelectedClipIds([])}>Clear clips</Button><Button variant="primary" disabled={clips.length === 0 || loadingDetails || checkingVideos} onClick={() => void requestOperation("play")}>{checkingVideos ? <Loader2 className="animate-spin" size={16} /> : <ListVideo size={16} />}Play all</Button><Button disabled={selectedExportClips.length === 0 || exporting || checkingVideos} onClick={() => void requestOperation("export")}>{exporting || checkingVideos ? <Loader2 className="animate-spin" size={16} /> : <Archive size={16} />}{checkingVideos ? "Preparing export..." : exporting ? exportStatus || "Exporting…" : `Export clips (${selectedExportClips.length})`}</Button></div></Panel>
        {sortedVideoMatches.length ? <Panel className="overflow-hidden"><div className="border-b border-white/10 px-4 py-3"><FieldLabel>Full match videos</FieldLabel><p className="mt-1 text-xs text-slate-500">Matches ordered by date. Export uses the selected scoreboard and sound options; copy link sends the original full match.</p></div><div className="hidden grid-cols-[minmax(0,1fr)_9rem_14rem] gap-3 border-b border-white/[.06] px-4 py-2 text-[10px] font-semibold uppercase tracking-[.16em] text-slate-500 sm:grid"><span>Match</span><span>Date</span><span className="text-right">Video</span></div><div className="divide-y divide-white/[.06]">{sortedVideoMatches.map((match) => <div key={match.id} className="grid items-center gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_9rem_14rem] sm:gap-3"><div className="min-w-0"><p className="truncate text-sm font-medium text-white" title={match.title}>{match.title}</p><p className="mt-0.5 text-xs text-slate-500 sm:hidden">{formatReportDate(match.matchDate, locale)}</p></div><p className="hidden text-xs text-slate-400 sm:block">{formatReportDate(match.matchDate, locale)}</p><div className="grid grid-cols-2 gap-1"><Button size="sm" className="w-full justify-center" disabled={!match.video || exporting} onClick={() => void downloadFullMatch(match)}>{exporting ? <Loader2 size={14} className="animate-spin"/> : <Download size={14}/>} {match.video ? "Export" : "Unavailable"}</Button><Button size="sm" variant="secondary" className="w-full justify-center" disabled={match.video?.storageStatus !== "READY" || creatingLinkId === match.id} onClick={() => void copyFullMatchLink(match)}>{creatingLinkId === match.id ? <Loader2 size={14} className="animate-spin"/> : <Link2 size={14}/>}Copy link</Button></div></div>)}</div></Panel> : null}
        {playing && clips[playing.index] ? <div ref={workspaceRef} data-video-workspace data-report-workspace className="grid items-stretch gap-4 lg:grid-cols-[minmax(0,1fr)_19rem]">
          <Panel className="report-video-panel self-start overflow-hidden">
            <div className="report-video-frame relative aspect-video bg-black"><video key={`${playing.url}-${clips[playing.index].analysis.id}-${clips[playing.index].moment.id}`} ref={videoRef} src={playing.url} crossOrigin="anonymous" className="h-full w-full object-contain" muted={!soundEnabled} playsInline onLoadedMetadata={handleLoadedMetadata} onTimeUpdate={handleTimeUpdate} onPlay={() => setIsPlaying(true)} onPause={() => setIsPlaying(false)} /><BroadcastScoreboard match={clips[playing.index].match} currentTime={currentTime}/></div>
            <div className="border-t border-white/10 p-2">
              <input aria-label="Clip position" type="range" min={clips[playing.index].moment.startTimeSeconds} max={Math.min(videoDuration || clips[playing.index].moment.endTimeSeconds, clips[playing.index].moment.endTimeSeconds)} step={.1} value={Math.max(clips[playing.index].moment.startTimeSeconds, Math.min(currentTime, clips[playing.index].moment.endTimeSeconds))} onChange={(event) => seekTo(Number(event.target.value))} className="h-1.5 w-full cursor-pointer accent-cyan-300"/>
              <div className="mt-2 flex flex-wrap items-center gap-1">
                <Button size="icon" className="h-8 w-8" title="Back 5 seconds (left arrow)" onClick={() => seekTo(currentTime - 5)}><RotateCcw size={13}/></Button>
                <Button size="icon" className="h-8 w-8" variant="primary" aria-label={isPlaying ? "Pause" : "Play"} onClick={() => isPlaying ? videoRef.current?.pause() : videoRef.current?.play()}>{isPlaying ? <Pause size={15}/> : <Play size={15}/>}</Button>
                <Button size="icon" className="h-8 w-8" title="Forward 5 seconds (right arrow)" onClick={() => seekTo(currentTime + 5)}><ChevronsRight size={13}/></Button>
                <div className="ml-1 flex overflow-hidden rounded-md border border-white/10">{[1, 2, 4].map((rate) => <button key={rate} type="button" className={`h-8 px-2 text-[10px] transition ${playbackRate === rate ? "bg-cyan-300 text-slate-950" : "bg-white/[.04] text-slate-300 hover:bg-white/[.1]"}`} onClick={() => changePlaybackRate(rate)}>{rate}×</button>)}</div>
                <VideoAudioToggle soundEnabled={soundEnabled} onChange={setSoundEnabled}/>
                <span className="ml-auto font-mono text-xs text-slate-300">{formatPreciseTime(currentTime)}</span>
                <VideoFullscreenButton targetRef={workspaceRef}/>
              </div>
              <div className="mt-2 min-w-0 border-t border-white/[.06] pt-2"><p className="truncate text-sm text-white">{clips[playing.index].match.title} · Analysing: {clips[playing.index].analysis.analysedTeamName}</p><p className="text-xs text-slate-500">Clip {playing.index + 1} of {clips.length} · {clips[playing.index].moment.momentType.name}</p></div>
            </div>
          </Panel>
          <div className="report-clip-list relative min-h-48 lg:min-h-0"><Panel className="divide-y divide-white/[.06] overflow-y-auto lg:absolute lg:inset-0"><div className="sticky top-0 z-10 border-b border-white/10 bg-pitch-950 px-3 py-2 text-xs uppercase tracking-[.18em] text-slate-500">Clips ({clips.length})</div>{clips.map((clip, index) => <ReportClipRow key={reportClipKey(clip)} clip={clip} active={playing?.index === index} selected={selectedClipIds.includes(reportClipKey(clip))} compact onSelect={() => toggleClip(reportClipKey(clip))} onPlay={() => { setContinuous(false); void openClip(index, true); }} onOutcome={(outcome) => void toggleReportOutcome(clip, outcome)} onEdit={() => setEditingClip(clip)} onEditSubmoment={(submoment) => { stopPlayback(); setEditingSubmoment({ clip, submoment }); }} onDelete={() => void deleteReportMoment(clip)} />)}</Panel></div>
          {editingClip && settings ? <MomentEditDialog moment={editingClip.moment} momentTypes={settings.momentTypes} duration={editingClip.match.video?.durationSeconds || 0} onSave={(_momentId, input) => updateReportMoment(editingClip, input)} onClose={() => setEditingClip(null)} /> : null}
          {submomentDialog}
        </div> : <Panel className="divide-y divide-white/[.06] overflow-hidden">{clips.length === 0 ? <div className="flex flex-col items-center p-10 text-center"><FileVideo className="text-slate-600" size={42} /><p className="mt-3 text-sm text-slate-400">Select at least one saved analysis to display clips.</p></div> : clips.map((clip, index) => <ReportClipRow key={reportClipKey(clip)} clip={clip} active={false} selected={selectedClipIds.includes(reportClipKey(clip))} onSelect={() => toggleClip(reportClipKey(clip))} onPlay={() => { setContinuous(false); void openClip(index, true); }} onOutcome={(outcome) => void toggleReportOutcome(clip, outcome)} onEdit={() => setEditingClip(clip)} onEditSubmoment={(submoment) => { stopPlayback(); setEditingSubmoment({ clip, submoment }); }} onDelete={() => void deleteReportMoment(clip)} />)}</Panel>}
      </div>
    </div>
    {pendingOperation && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"><Panel className="max-h-[90vh] w-full max-w-2xl overflow-y-auto border-cyan-300/30 bg-pitch-950 shadow-2xl"><div className="flex items-start justify-between gap-4 border-b border-white/10 p-5"><div><p className="text-xs uppercase tracking-[.2em] text-cyan-200/80">Prepare {pendingOperation === "play" ? "playback" : "export"}</p><h2 className="mt-2 text-xl font-semibold text-white">Add missing videos</h2><p className="mt-2 text-sm text-slate-400">The action starts automatically as soon as all videos are available.</p></div><Button size="icon" variant="ghost" aria-label="Close" onClick={() => { pendingExportDirectoryRef.current = null; setPendingOperation(null); setMissingVideos([]); }}><X size={17} /></Button></div><div className="p-5"><label className="mb-4 flex cursor-pointer items-center justify-center gap-2 rounded-md border border-dashed border-cyan-300/35 bg-cyan-300/[.06] p-4 text-sm font-medium text-cyan-100 hover:bg-cyan-300/10"><CheckSquare size={17} />Select multiple videos<input type="file" accept="video/*" multiple className="hidden" onChange={(event) => void addSeveralVideos(event.target.files)} /></label>{videoPreparationError && <div className="mb-4 rounded-md border border-amber-300/30 bg-amber-500/10 p-3 text-sm text-amber-100">{videoPreparationError}</div>}<div className="space-y-2">{missingVideos.map((match) => <div key={match.id} className="flex flex-col gap-3 rounded-md border border-white/10 bg-white/[.035] p-3 sm:flex-row sm:items-center sm:justify-between"><div className="min-w-0"><p className="truncate text-sm font-medium text-white">{match.title}</p><p className="mt-1 truncate text-xs text-slate-500">Expected: {match.video?.fileName || "video for this match"}</p></div><label className="inline-flex h-9 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-md border border-white/10 bg-white/[.06] px-3 text-sm text-slate-100 hover:bg-white/[.1]"><FileVideo size={15} />Select video<input type="file" accept="video/*" className="hidden" onChange={(event) => void addVideo(match, event.target.files?.[0])} /></label></div>)}</div></div></Panel></div>}
    {editingClip && settings && !playing ? <MomentEditDialog moment={editingClip.moment} momentTypes={settings.momentTypes} duration={editingClip.match.video?.durationSeconds || 0} onSave={(_momentId, input) => updateReportMoment(editingClip, input)} onClose={() => setEditingClip(null)} /> : null}
    {!playing ? submomentDialog : null}
  </div>;
}

function ReportClipRow({
  clip,
  active,
  selected,
  compact = false,
  onSelect,
  onPlay,
  onOutcome,
  onEdit,
  onEditSubmoment,
  onDelete,
}: {
  clip: ReportClip;
  active: boolean;
  selected: boolean;
  compact?: boolean;
  onSelect: () => void;
  onPlay: () => void;
  onOutcome: (outcome: "positive" | "negative") => void;
  onEdit: () => void;
  onEditSubmoment: (submoment: SubMomentRecord) => void;
  onDelete: () => void;
}) {
  return (
    <div className={active ? "bg-cyan-300/10" : "hover:bg-white/[.035]"}>
      <div className="flex items-start gap-2 px-3 pb-2 pt-3">
        <input type="checkbox" checked={selected} onChange={onSelect} className="mt-1 h-4 w-4 shrink-0 cursor-pointer accent-cyan-300" aria-label={selected ? "Remove clip from export" : "Select clip for export"}/>
        <button type="button" onClick={onPlay} className="flex min-w-0 flex-1 items-center gap-3 text-left">
          <Play size={15} className="shrink-0 text-cyan-200" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm text-white">{clip.match.title} · Analysing: {clip.analysis.analysedTeamName}</span>
            <span className="block truncate text-xs text-slate-500">{clip.moment.momentType.name} · {formatPreciseTime(clip.moment.startTimeSeconds)} – {formatPreciseTime(clip.moment.endTimeSeconds)}</span>
          </span>
          <Badge className="shrink-0">{clip.moment.subMoments.length}{compact ? "" : " sub."}</Badge>
        </button>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-1 px-3 pb-3">
        <OutcomeButtons value={clip.moment.outcome} onChange={onOutcome} />
        <Button size="sm" variant="secondary" className="h-7" onClick={onEdit}><Pencil size={12} />Edit</Button>
        <Button size="sm" variant="danger" className="h-7" onClick={onDelete}><Trash2 size={12} />Delete</Button>
      </div>
      {clip.moment.subMoments.length > 0 ? <details className="border-t border-white/[.06] px-3 pb-2 text-xs">
        <summary className="cursor-pointer py-2 text-slate-400 hover:text-white">Submoments ({clip.moment.subMoments.length})</summary>
        {clip.moment.subMoments.map((submoment) => <div key={submoment.id} className="flex items-center justify-between gap-2 border-t border-white/[.06] py-2">
          <span className="min-w-0 text-slate-200"><span className="block truncate">{submoment.subMomentType.name}</span><span className="font-mono text-slate-500">{submoment.timeSeconds === null ? "—" : formatPreciseTime(submoment.timeSeconds)}</span></span>
          <Button size="sm" variant="secondary" className="h-7 shrink-0" onClick={() => onEditSubmoment(submoment)} aria-label={`Edit submoment ${submoment.subMomentType.name}`}><Pencil size={12} />Edit</Button>
        </div>)}
      </details> : null}
    </div>
  );
}

function reportClipKey(clip: ReportClip) { return `${clip.analysis.id}:${clip.moment.id}`; }

function formatReportDate(value: string | null, locale: Locale) {
  if (!value) return "No date";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "No date";
  return new Intl.DateTimeFormat(locale === "pt" ? "pt-PT" : "en-GB", { day: "2-digit", month: "2-digit", year: "numeric" }).format(date);
}

function isMatchInDateRange(value: string | null, startDate: string, endDate: string) {
  if (!startDate && !endDate) return true;
  if (!value) return false;
  const date = value.slice(0, 10);
  return (!startDate || date >= startDate) && (!endDate || date <= endDate);
}

function compareMatchDates(a: Pick<MatchSummary, "matchDate" | "title">, b: Pick<MatchSummary, "matchDate" | "title">) {
  const aDate = a.matchDate?.slice(0, 10) ?? "";
  const bDate = b.matchDate?.slice(0, 10) ?? "";
  return bDate.localeCompare(aDate) || a.title.localeCompare(b.title);
}

function safeName(value: string) { return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[<>:"/\\|?*\u0000-\u001F]/g, "-").replace(/\s+/g, " ").trim() || "Unnamed"; }

function toCsv(rows: string[][]) {
  return `\uFEFF${rows.map((row) => row.map((value) => `"${value.replace(/"/g, '""')}"`).join(",")).join("\r\n")}`;
}
