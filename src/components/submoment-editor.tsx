"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, ChevronLeft, ChevronRight, ChevronsRight, Cloud, FileVideo, GripVertical, ListVideo, Loader2, Pause, Pencil, Play, Plus, RotateCcw, Trash2, Upload, X } from "lucide-react";
import { CloudVideoLibrary } from "@/components/cloud-video-library";
import { BroadcastScoreboard } from "@/components/broadcast-scoreboard";
import { MomentEditDialog } from "@/components/moment-edit-dialog";
import { OutcomeButtons } from "@/components/outcome-buttons";
import { SubmomentEditDialog } from "@/components/submoment-edit-dialog";
import { Badge, Button, FieldLabel, Panel, Select, TextInput } from "@/components/ui";
import { useVideoKeyboardSeek, VideoFullscreenButton } from "@/components/video-controls";
import { useSoundPreference, VideoAudioToggle } from "@/components/video-audio-toggle";
import { cn } from "@/lib/cn";
import { canonicalOutcome, displayMomentType, displayOutcome, filterMomentSubMoments, perspectiveMomentTypeChoices, perspectiveQuery, type AnalysisPerspective } from "@/lib/analysis-perspective";
import type { MatchDetail, MomentRecord, SettingsPayload, SubMomentRecord, SubMomentTypeRecord, UpdateMomentInput, UpdateSubMomentInput } from "@/lib/domain";
import { apiFetch } from "@/lib/http";
import { getRememberedMatchVideo, rememberMatchVideo } from "@/lib/local-video-store";
import { attachCloudVideo, getCloudVideoLibrary, getRemoteVideoUrl, uploadMatchVideo, type CloudVideoAsset } from "@/lib/remote-video-store";
import { getSubMomentGroupCode, getSubMomentTypesForMoment } from "@/lib/taxonomy";
import { formatBytes, formatPreciseTime, formatTime } from "@/lib/time";

export function SubmomentEditor({ matchId, perspective }: { matchId: string; perspective: AnalysisPerspective }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const [match, setMatch] = useState<MatchDetail | null>(null);
  const [settings, setSettings] = useState<SettingsPayload | null>(null);
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [filterId, setFilterId] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [continuous, setContinuous] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [pendingType, setPendingType] = useState<SubMomentTypeRecord | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoringVideo, setRestoringVideo] = useState(true);
  const [editingSubmoment, setEditingSubmoment] = useState<SubMomentRecord | null>(null);
  const [editingMoment, setEditingMoment] = useState<MomentRecord | null>(null);
  const [managingType, setManagingType] = useState<SubMomentTypeRecord | "new" | null>(null);
  const [typeName, setTypeName] = useState("");
  const [typeCode, setTypeCode] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [cloudLibraryOpen, setCloudLibraryOpen] = useState(false);
  const [cloudAssets, setCloudAssets] = useState<CloudVideoAsset[]>([]);
  const [cloudLoading, setCloudLoading] = useState(false);
  const [cloudError, setCloudError] = useState<string | null>(null);
  const [attachingAssetId, setAttachingAssetId] = useState<string | null>(null);
  const [draggingMomentId, setDraggingMomentId] = useState<string | null>(null);
  const [dragOverMomentId, setDragOverMomentId] = useState<string | null>(null);
  const [reorderingMoments, setReorderingMoments] = useState(false);
  const [draggingTypeId, setDraggingTypeId] = useState<string | null>(null);
  const [dragOverTypeId, setDragOverTypeId] = useState<string | null>(null);
  const [reorderingTypes, setReorderingTypes] = useState(false);
  const { soundEnabled, setSoundEnabled } = useSoundPreference();

  useEffect(() => {
    void apiFetch(`/api/matches/${matchId}/analyses`, {
      method: "POST",
      body: JSON.stringify({ perspective }),
    }).catch((saveError: Error) => setError(saveError.message));
  }, [matchId, perspective]);
  const matchLoaded = match !== null;
  const videoStorageStatus = match?.video?.storageStatus;
  const videoUpdatedAt = match?.video?.updatedAt;

  useEffect(() => {
    Promise.all([apiFetch<MatchDetail>(`/api/matches/${matchId}?${perspectiveQuery(perspective)}`), apiFetch<SettingsPayload>("/api/settings")])
      .then(([matchData, settingsData]) => { const firstTypeId = perspectiveMomentTypeChoices(settingsData.momentTypes, perspective)[0]?.id || ""; setMatch(matchData); setSettings(settingsData); setFilterId(firstTypeId); setSelectedId(matchData.moments.find((moment) => moment.momentTypeId === firstTypeId)?.id || null); })
      .catch((err: Error) => setError(err.message));
  }, [matchId, perspective]);

  useEffect(() => {
    if (!matchLoaded) return;
    let active = true;
    (videoStorageStatus === "READY" ? getRemoteVideoUrl(matchId, "analysis").catch(() => null) : Promise.resolve(null))
      .then(async (remote) => {
        if (!active) return;
        if (remote) { setSourceUrl(remote.url); return; }
        const file = await getRememberedMatchVideo(matchId).catch(() => null);
        if (active && file) setSourceUrl(URL.createObjectURL(file));
      })
      .catch(() => undefined)
      .finally(() => { if (active) setRestoringVideo(false); });
    return () => { active = false; };
  }, [matchId, matchLoaded, videoStorageStatus, videoUpdatedAt]);

  useEffect(() => () => { if (sourceUrl?.startsWith("blob:")) URL.revokeObjectURL(sourceUrl); }, [sourceUrl]);

  const moments = useMemo(() => (match?.moments || []).filter((moment) => moment.momentTypeId === filterId).sort((a, b) => a.sortOrder - b.sortOrder || a.startTimeSeconds - b.startTimeSeconds), [filterId, match?.moments]);
  const canonicalMomentTypes = useMemo(() => settings?.momentTypes || [], [settings?.momentTypes]);
  const momentTypeChoices = useMemo(() => perspectiveMomentTypeChoices(canonicalMomentTypes, perspective), [canonicalMomentTypes, perspective]);
  const selectedIndex = moments.findIndex((moment) => moment.id === selectedId);
  const selectedMoment = selectedIndex >= 0 ? moments[selectedIndex] : moments[0] || null;
  const availableSubmoments = useMemo(() => getSubMomentTypesForMoment(
    settings?.subMomentTypes || [],
    selectedMoment ? displayMomentType(selectedMoment.momentType, canonicalMomentTypes, perspective) : null,
  ), [canonicalMomentTypes, perspective, selectedMoment, settings?.subMomentTypes]);
  const selectedDisplayMomentType = selectedMoment
    ? displayMomentType(selectedMoment.momentType, canonicalMomentTypes, perspective)
    : null;
  const newSubMomentPrefix = selectedDisplayMomentType ? getSubMomentGroupCode(selectedDisplayMomentType) : "SUB";

  function selectMoment(moment: MomentRecord, play = false) {
    setSelectedId(moment.id); setPendingType(null);
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = moment.startTimeSeconds;
    if (play) void video.play(); else video.pause();
  }

  function changeFilter(nextFilterId: string) {
    const first = match?.moments.find((moment) => moment.momentTypeId === nextFilterId) || null;
    setFilterId(nextFilterId); setSelectedId(first?.id || null); setContinuous(false); setPendingType(null);
    if (first && videoRef.current) { videoRef.current.pause(); videoRef.current.currentTime = first.startTimeSeconds; }
  }

  function togglePlayback() {
    const video = videoRef.current; if (!video || !selectedMoment) return;
    if (!video.paused) { video.pause(); return; }
    if (video.currentTime < selectedMoment.startTimeSeconds || video.currentTime >= selectedMoment.endTimeSeconds) video.currentTime = selectedMoment.startTimeSeconds;
    void video.play();
  }

  function seekTo(seconds: number) { const video = videoRef.current; if (!video || !selectedMoment) return; const next = Math.max(selectedMoment.startTimeSeconds, Math.min(selectedMoment.endTimeSeconds, seconds)); video.currentTime = next; setCurrentTime(next); }
  useVideoKeyboardSeek(videoRef, seekTo, Boolean(sourceUrl && selectedMoment));

  function changePlaybackRate(rate: number) {
    setPlaybackRate(rate);
    if (videoRef.current) videoRef.current.playbackRate = rate;
  }

  function startAll() {
    if (!sourceUrl || moments.length === 0) return;
    setContinuous(true); selectMoment(moments[0], true);
  }

  function handleTimeUpdate() {
    const video = videoRef.current; if (!video || !selectedMoment) return;
    setCurrentTime(video.currentTime);
    if (video.currentTime < selectedMoment.endTimeSeconds - 0.04) return;
    if (continuous && selectedIndex < moments.length - 1) selectMoment(moments[selectedIndex + 1], true);
    else { video.pause(); setContinuous(false); video.currentTime = selectedMoment.endTimeSeconds; }
  }

  async function updateMoment(momentId: string, input: UpdateMomentInput) {
    setError(null);
    const saved = await apiFetch<MomentRecord>(`/api/moments/${momentId}`, { method: "PATCH", body: JSON.stringify(input) });
    setMatch((current) => current ? {
      ...current,
      moments: current.moments.map((moment) => moment.id === saved.id ? filterMomentSubMoments(saved, perspective) : moment),
    } : current);
    if (saved.momentTypeId !== filterId) {
      const next = match?.moments.find((moment) => moment.id !== saved.id && moment.momentTypeId === filterId);
      setSelectedId(next?.id || null);
    } else {
      setSelectedId(saved.id);
    }
    setEditingMoment(null);
  }

  async function toggleMomentOutcome(moment: MomentRecord, outcome: "positive" | "negative") {
    try {
      const visibleOutcome = displayOutcome(moment.outcome, perspective);
      await updateMoment(moment.id, { outcome: visibleOutcome === outcome ? null : canonicalOutcome(outcome, perspective) });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not classify the moment.");
    }
  }

  async function deleteMoment(moment: MomentRecord) {
    if (!confirm(`Delete this moment and its ${moment.subMoments.length} submoment${moment.subMoments.length === 1 ? "" : "s"}?`)) return;
    setError(null);
    try {
      await apiFetch<void>(`/api/moments/${moment.id}`, { method: "DELETE" });
      const next = moments.find((item) => item.id !== moment.id) || null;
      setMatch((current) => current ? {
        ...current,
        momentCount: Math.max(0, current.momentCount - 1),
        moments: current.moments.filter((item) => item.id !== moment.id),
      } : current);
      setSelectedId(next?.id || null);
      setEditingMoment(null);
      setContinuous(false);
      videoRef.current?.pause();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not delete the moment.");
    }
  }

  async function reorderMoments(sourceId: string, targetId: string) {
    if (sourceId === targetId || reorderingMoments) return;
    const sourceIndex = moments.findIndex((moment) => moment.id === sourceId);
    const targetIndex = moments.findIndex((moment) => moment.id === targetId);
    if (sourceIndex < 0 || targetIndex < 0) return;
    const reordered = [...moments];
    const [moved] = reordered.splice(sourceIndex, 1);
    reordered.splice(targetIndex, 0, moved);
    setReorderingMoments(true); setError(null);
    try {
      await apiFetch<void>("/api/moments/reorder", { method: "POST", body: JSON.stringify({ momentIds: reordered.map((moment) => moment.id) }) });
      const positions = new Map(reordered.map((moment, sortOrder) => [moment.id, sortOrder]));
      setMatch((current) => current ? { ...current, moments: current.moments.map((moment) => positions.has(moment.id) ? { ...moment, sortOrder: positions.get(moment.id) as number } : moment) } : current);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not change the clip position.");
    } finally {
      setReorderingMoments(false); setDraggingMomentId(null); setDragOverMomentId(null);
    }
  }

  async function reorderTypes(sourceId: string, targetId: string) {
    if (!settings || sourceId === targetId || reorderingTypes) return;
    const ids = availableSubmoments.map((type) => type.id);
    const sourceIndex = ids.indexOf(sourceId);
    const targetIndex = ids.indexOf(targetId);
    if (sourceIndex < 0 || targetIndex < 0) return;
    const orderedIds = [...ids];
    const [moved] = orderedIds.splice(sourceIndex, 1);
    orderedIds.splice(targetIndex, 0, moved);
    const previous = settings;
    const positions = new Map(orderedIds.map((id, sortOrder) => [id, sortOrder]));
    const reorderedTypes = orderedIds.map((id) => {
      const type = settings.subMomentTypes.find((item) => item.id === id)!;
      return { ...type, sortOrder: positions.get(id)! };
    });
    let reorderIndex = 0;
    setSettings({ ...settings, subMomentTypes: settings.subMomentTypes.map((type) => positions.has(type.id) ? reorderedTypes[reorderIndex++] : type) });
    setReorderingTypes(true); setError(null);
    try {
      await apiFetch<void>("/api/settings/submoment-types/reorder", { method: "POST", body: JSON.stringify({ subMomentTypeIds: orderedIds }) });
    } catch (caught) {
      setSettings(previous);
      setError(caught instanceof Error ? caught.message : "Could not reorder the submoments.");
    } finally {
      setReorderingTypes(false); setDraggingTypeId(null); setDragOverTypeId(null);
    }
  }

  function chooseType(type: SubMomentTypeRecord) {
    videoRef.current?.pause(); setContinuous(false); setPendingType(type);
  }

  async function saveSubmoment() {
    if (!selectedMoment || !pendingType) return;
    setSaving(true); setError(null);
    try {
      const saved = await apiFetch<SubMomentRecord>(`/api/moments/${selectedMoment.id}/submoments`, { method: "POST", body: JSON.stringify({ perspective, subMomentTypeId: pendingType.id, timeSeconds: Math.min(selectedMoment.endTimeSeconds, Math.max(selectedMoment.startTimeSeconds, currentTime)), fieldX: null, fieldY: null, goalX: null, goalY: null }) });
      setMatch((current) => current ? { ...current, moments: current.moments.map((moment) => moment.id === selectedMoment.id ? { ...moment, subMoments: [...moment.subMoments, saved] } : moment) } : current);
      setPendingType(null);
    } catch (err) { setError(err instanceof Error ? err.message : "Could not save the submoment."); }
    finally { setSaving(false); }
  }

  async function deleteSubmoment(id: string) {
    if (!selectedMoment || !confirm("Delete this submoment?")) return;
    await apiFetch(`/api/submoments/${id}`, { method: "DELETE" });
    setMatch((current) => current ? { ...current, moments: current.moments.map((moment) => moment.id === selectedMoment.id ? { ...moment, subMoments: moment.subMoments.filter((sub) => sub.id !== id) } : moment) } : current);
  }

  async function toggleSubmomentOutcome(submoment: SubMomentRecord, outcome: "positive" | "negative") {
    if (!selectedMoment) return;
    setError(null);
    try {
      const visibleOutcome = displayOutcome(submoment.outcome, perspective);
      const saved = await apiFetch<SubMomentRecord>(`/api/submoments/${submoment.id}`, { method: "PATCH", body: JSON.stringify({ outcome: visibleOutcome === outcome ? null : canonicalOutcome(outcome, perspective) }) });
      setMatch((current) => current ? { ...current, moments: current.moments.map((moment) => moment.id === selectedMoment.id ? { ...moment, subMoments: moment.subMoments.map((sub) => sub.id === saved.id ? saved : sub) } : moment) } : current);
    } catch (err) { setError(err instanceof Error ? err.message : "Could not classify the submoment."); }
  }

  function editSubmoment(submoment: SubMomentRecord) {
    setEditingSubmoment(submoment);
  }

  async function saveEditedSubmoment(submomentId: string, input: UpdateSubMomentInput) {
    if (!selectedMoment) return;
    setSaving(true); setError(null);
    try {
      const saved = await apiFetch<SubMomentRecord>(`/api/submoments/${submomentId}`, { method: "PATCH", body: JSON.stringify(input) });
      setMatch((current) => current ? { ...current, moments: current.moments.map((moment) => moment.id === selectedMoment.id ? { ...moment, subMoments: moment.subMoments.map((sub) => sub.id === saved.id ? saved : sub).sort((a, b) => (a.timeSeconds ?? 0) - (b.timeSeconds ?? 0)) } : moment) } : current);
      setEditingSubmoment(null);
    } catch (err) { setError(err instanceof Error ? err.message : "Could not update the submoment."); }
    finally { setSaving(false); }
  }

  function openNewType() {
    setManagingType("new"); setTypeName(""); setTypeCode("");
  }

  function openEditType(type: SubMomentTypeRecord) {
    setManagingType(type); setTypeName(type.name); setTypeCode(type.code);
  }

  async function saveManagedType() {
    if (!settings || !typeName.trim() || !typeCode.trim()) return;
    setSaving(true); setError(null);
    try {
      const saved = managingType === "new"
        ? await apiFetch<SubMomentTypeRecord>("/api/settings/submoment-types", { method: "POST", body: JSON.stringify({ name: typeName, code: typeCode }) })
        : await apiFetch<SubMomentTypeRecord>(`/api/settings/submoment-types/${managingType?.id}`, { method: "PATCH", body: JSON.stringify({ name: typeName, code: typeCode }) });
      setSettings({ ...settings, subMomentTypes: managingType === "new" ? [...settings.subMomentTypes, saved] : settings.subMomentTypes.map((type) => type.id === saved.id ? saved : type) });
      setManagingType(null);
    } catch (err) { setError(err instanceof Error ? err.message : "Could not save the submoment type."); }
    finally { setSaving(false); }
  }

  async function deleteType(type: SubMomentTypeRecord) {
    if (!settings || !confirm(`Delete submoment type ${type.name}?`)) return;
    setError(null);
    try {
      await apiFetch<void>(`/api/settings/submoment-types/${type.id}`, { method: "DELETE" });
      setSettings({ ...settings, subMomentTypes: settings.subMomentTypes.filter((item) => item.id !== type.id) });
      setPendingType((current) => current?.id === type.id ? null : current);
    } catch (err) { setError(err instanceof Error ? err.message : "Could not delete the submoment type."); }
  }

  async function loadVideo(file?: File) {
    if (!file) return;
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    setSourceUrl(URL.createObjectURL(file));
    await rememberMatchVideo(matchId, file).catch(() => setError("The video opened, but it may need to be selected again for local clip export."));
    setError(null);
    setUploading(true);
    setUploadProgress(0);
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    try {
      const result = await uploadMatchVideo(matchId, file, ({ progress, detail }) => {
        setUploadProgress(progress);
        setError(`${detail} ${Math.round(progress * 100)}%`);
      }, controller.signal);
      const [remote, savedMatch] = await Promise.all([getRemoteVideoUrl(matchId, "analysis"), apiFetch<MatchDetail>(`/api/matches/${matchId}?${perspectiveQuery(perspective)}`)]);
      setSourceUrl(remote.url);
      setMatch(savedMatch);
      setError(result.resumed ? "Video upload resumed and completed successfully." : "Video stored securely in Cloudflare R2.");
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : "The video could not be uploaded.");
    } finally {
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
      setUploading(false);
    }
  }

  async function loadCloudLibrary() {
    setCloudLoading(true);
    setCloudError(null);
    try {
      setCloudAssets((await getCloudVideoLibrary()).assets);
    } catch (cloudLoadError) {
      setCloudError(cloudLoadError instanceof Error ? cloudLoadError.message : "Could not load the cloud library.");
    } finally {
      setCloudLoading(false);
    }
  }

  function openCloudLibrary() {
    setCloudLibraryOpen(true);
    void loadCloudLibrary();
  }

  async function selectCloudVideo(asset: CloudVideoAsset) {
    setAttachingAssetId(asset.id);
    setCloudError(null);
    try {
      await attachCloudVideo(matchId, asset.id);
      const [remote, savedMatch] = await Promise.all([getRemoteVideoUrl(matchId, "analysis"), apiFetch<MatchDetail>(`/api/matches/${matchId}?${perspectiveQuery(perspective)}`)]);
      if (sourceUrl?.startsWith("blob:")) URL.revokeObjectURL(sourceUrl);
      setSourceUrl(remote.url);
      setMatch(savedMatch);
      setRestoringVideo(false);
      setCloudLibraryOpen(false);
      setError(`${asset.fileName} selected from the shared cloud library.`);
    } catch (attachError) {
      setCloudError(attachError instanceof Error ? attachError.message : "Could not use this cloud video.");
    } finally {
      setAttachingAssetId(null);
    }
  }

  if (error && !match) return <Panel className="p-5 text-red-100">{error}</Panel>;
  if (!match || !settings) return <div className="h-[70vh] animate-pulse rounded-lg bg-white/[.04]" />;

  return <div className="flex min-h-0 flex-col gap-2 xl:h-[calc(100dvh-6.5rem)] xl:overflow-hidden">
    <input ref={inputRef} type="file" accept="video/*" className="hidden" onChange={(event) => { void loadVideo(event.target.files?.[0]); event.currentTarget.value = ""; }} />
    <Panel className="flex shrink-0 flex-wrap items-center gap-2 px-2 py-1.5"><Link href={`/analysis/${matchId}?${perspectiveQuery(perspective)}`} className="inline-flex h-8 items-center gap-1.5 rounded-md border border-white/10 bg-white/[.04] px-2.5 text-[10px] font-semibold text-slate-300 transition hover:bg-white/[.08] hover:text-white"><ArrowLeft size={12} />Video analysis</Link><Badge className="max-w-36 truncate border-cyan-300/25 bg-cyan-300/10 text-cyan-100" title={`Analysing ${perspective === "team" ? match.teamName || match.opponentName : match.opponentName}`}>Analysing: {perspective === "team" ? match.teamName || match.opponentName : match.opponentName}</Badge><label className="flex min-w-56 flex-1 items-center gap-2"><span className="shrink-0 text-[9px] font-semibold uppercase tracking-[.16em] text-slate-500">Moment</span><Select className="h-8 min-w-0 flex-1 py-0 text-xs" value={filterId} onChange={(event) => changeFilter(event.target.value)}>{momentTypeChoices.map((type) => <option key={type.id} value={type.id}>{type.name} ({match.moments.filter((moment) => moment.momentTypeId === type.id).length})</option>)}</Select></label><Badge>{selectedIndex >= 0 ? `${selectedIndex + 1} / ${moments.length}` : `0 / ${moments.length}`}</Badge><Button size="sm" className="h-8 whitespace-nowrap" variant="primary" onClick={startAll} disabled={!sourceUrl || moments.length === 0}><ListVideo size={13} />Play all ({moments.length})</Button><Button size="sm" className="h-8 whitespace-nowrap" variant="secondary" disabled={uploading} onClick={openCloudLibrary}><Cloud size={13} />Cloud library</Button><Button size="sm" className="h-8 whitespace-nowrap" variant={uploading ? "danger" : "secondary"} onClick={() => uploading ? uploadAbortRef.current?.abort() : inputRef.current?.click()}>{uploading ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}{uploading ? `Cancel ${Math.round(uploadProgress * 100)}%` : match.video?.storageStatus === "READY" ? "Replace video" : "Upload video"}</Button></Panel>
    {error && <div className="fixed bottom-4 right-4 z-50 flex max-w-sm items-start gap-2 rounded-lg border border-amber-300/30 bg-pitch-950/95 px-3 py-2 text-xs text-amber-100 shadow-2xl"><span className="min-w-0 flex-1">{error}</span><button type="button" aria-label="Close message" onClick={() => setError(null)}><X size={13} /></button></div>}
    {managingType ? <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4" role="dialog" aria-modal="true"><Panel className="w-full max-w-md p-5"><div className="flex items-center justify-between"><h2 className="text-lg font-semibold text-white">{managingType === "new" ? "Add submoment" : "Edit submoment type"}</h2><Button size="icon" variant="ghost" aria-label="Close" onClick={() => setManagingType(null)}><X size={16} /></Button></div><div className="mt-4 grid gap-4"><label className="grid gap-2"><FieldLabel>Name</FieldLabel><TextInput value={typeName} onChange={(event) => { const name = event.target.value; setTypeName(name); if (managingType === "new") setTypeCode(name.trim() ? createUniqueSubMomentCode(newSubMomentPrefix, name, settings.subMomentTypes) : ""); }} placeholder="Submoment name" /></label><label className="grid gap-2"><FieldLabel>{managingType === "new" ? "Code (automatic)" : "Code"}</FieldLabel><TextInput value={typeCode} readOnly={managingType === "new"} onChange={(event) => setTypeCode(event.target.value.toUpperCase())} placeholder={`${newSubMomentPrefix}_SUBMOMENT`} className={managingType === "new" ? "cursor-default text-slate-400" : undefined} />{managingType === "new" ? <span className="text-[11px] text-slate-500">Generated automatically from the name and linked to this moment.</span> : null}</label></div><div className="mt-5 flex justify-end gap-2"><Button variant="secondary" onClick={() => setManagingType(null)}>Cancel</Button><Button variant="primary" disabled={saving || !typeName.trim() || !typeCode.trim()} onClick={() => void saveManagedType()}>{saving ? "Saving…" : "Save"}</Button></div></Panel></div> : null}
    <div ref={workspaceRef} data-video-workspace className="submoment-layout relative grid min-h-0 flex-1 items-stretch gap-2 xl:grid-cols-[18rem_minmax(0,1fr)_22rem]">
      {selectedMoment && sourceUrl ? <div className="absolute bottom-2 left-2 right-2 z-20 rounded-lg border border-white/10 bg-pitch-950/95 p-2 shadow-xl xl:left-[18.5rem] xl:right-[22.5rem]"><input aria-label="Moment position" type="range" min={selectedMoment.startTimeSeconds} max={selectedMoment.endTimeSeconds} step={.1} value={Math.max(selectedMoment.startTimeSeconds, Math.min(currentTime, selectedMoment.endTimeSeconds))} onChange={(event) => seekTo(Number(event.target.value))} className="h-1.5 w-full cursor-pointer accent-cyan-300"/><div className="mt-1 flex items-center justify-end gap-1"><span className="mr-auto font-mono text-xs text-slate-300">{formatPreciseTime(currentTime)}</span><Button size="icon" className="h-7 w-7" title="Back 5 seconds (left arrow)" onClick={() => seekTo(currentTime - 5)}><RotateCcw size={13}/></Button><Button size="icon" className="h-7 w-7" title="Forward 5 seconds (right arrow)" onClick={() => seekTo(currentTime + 5)}><ChevronsRight size={13}/></Button><VideoFullscreenButton targetRef={workspaceRef}/></div></div> : null}
      <div className="relative min-h-48 xl:min-h-0">
        <Panel className="overflow-y-auto xl:absolute xl:inset-0">
          <div className="sticky top-0 z-10 border-b border-white/10 bg-pitch-950 px-2.5 py-2 text-xs uppercase tracking-[.18em] text-slate-500">Clips ({moments.length})</div>
          {moments.length === 0 ? <p className="p-4 text-sm text-slate-400">There are no moments of this type.</p> : moments.map((moment, index) => (
            <div key={moment.id} onDragOver={(event) => { if (!draggingMomentId || draggingMomentId === moment.id) return; event.preventDefault(); event.dataTransfer.dropEffect = "move"; setDragOverMomentId(moment.id); }} onDragLeave={() => setDragOverMomentId((current) => current === moment.id ? null : current)} onDrop={(event) => { event.preventDefault(); const sourceId = draggingMomentId || event.dataTransfer.getData("text/plain"); if (sourceId) void reorderMoments(sourceId, moment.id); }} className={`flex min-h-9 items-center gap-1 border-b border-white/[.06] px-2 py-1 transition ${dragOverMomentId === moment.id ? "border-cyan-300 bg-cyan-300/15" : selectedMoment?.id === moment.id ? "bg-cyan-300/10" : "hover:bg-white/[.035]"} ${draggingMomentId === moment.id ? "opacity-50" : ""}`}>
              <button type="button" draggable={!reorderingMoments} onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", moment.id); setDraggingMomentId(moment.id); }} onDragEnd={() => { setDraggingMomentId(null); setDragOverMomentId(null); }} className="shrink-0 cursor-grab touch-none text-slate-600 hover:text-cyan-200 active:cursor-grabbing" title="Drag to change clip position" aria-label={`Drag clip ${index + 1} to change its position`}><GripVertical size={13} /></button>
              <button type="button" onClick={() => selectMoment(moment)} className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-cyan-100">
                <span className="w-4 shrink-0 font-mono text-[9px] text-slate-500">{index + 1}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-white">{formatPreciseTime(moment.startTimeSeconds)} – {formatPreciseTime(moment.endTimeSeconds)}</span>
                <span className="shrink-0 text-[9px] text-cyan-100">{moment.subMoments.length} sub.</span>
              </button>
              <OutcomeButtons compact value={displayOutcome(moment.outcome, perspective)} onChange={(outcome) => void toggleMomentOutcome(moment, outcome)} />
              <Button size="icon" variant="secondary" className="h-6 w-6 shrink-0" title="Edit clip" aria-label="Edit clip" onClick={() => setEditingMoment(moment)}><Pencil size={11} /></Button>
              <Button size="icon" variant="danger" className="h-6 w-6 shrink-0" title="Delete clip" aria-label="Delete clip" onClick={() => void deleteMoment(moment)}><Trash2 size={11} /></Button>
            </div>
          ))}
        </Panel>
      </div>
      <div className="space-y-3"><Panel className="overflow-hidden">
        <div className="relative aspect-video bg-black">
          {sourceUrl ? <><video ref={videoRef} src={sourceUrl} crossOrigin="anonymous" className="h-full w-full" muted={!soundEnabled} playsInline onLoadedMetadata={() => changePlaybackRate(playbackRate)} onTimeUpdate={handleTimeUpdate} onPlay={() => setIsPlaying(true)} onPause={() => setIsPlaying(false)} /><BroadcastScoreboard match={match} currentTime={currentTime}/></> : <div className="flex h-full flex-col items-center justify-center px-6 text-center"><FileVideo size={52} className="text-cyan-200" /><p className="mt-3 text-sm text-slate-400">{restoringVideo ? "Loading the cloud video…" : "Upload the video for this match."}</p>{!restoringVideo && match.video ? <div className="mt-4 w-full max-w-lg rounded-md border border-cyan-300/25 bg-cyan-300/[.07] p-3 text-left"><p className="text-[10px] font-medium uppercase tracking-[.18em] text-cyan-200/70">Expected video</p><p className="mt-1 truncate text-sm font-medium text-cyan-50">{match.video.fileName}</p><p className="mt-1 text-xs text-slate-400">{formatBytes(match.video.fileSize)} · {formatTime(match.video.durationSeconds)}</p></div> : null}{!restoringVideo ? <div className="mt-5 flex flex-wrap justify-center gap-2"><Button variant="primary" onClick={() => inputRef.current?.click()}><Upload size={16} />Upload new</Button><Button variant="secondary" onClick={openCloudLibrary}><Cloud size={16} />Cloud library</Button></div> : null}</div>}
          {uploading ? <div className="absolute inset-x-0 bottom-0 h-1 bg-white/10"><div className="h-full bg-cyan-300 transition-[width]" style={{ width: `${Math.round(uploadProgress * 100)}%` }} /></div> : null}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 p-3"><div className="flex items-center gap-2"><Button size="icon" disabled={selectedIndex <= 0} onClick={() => selectMoment(moments[selectedIndex - 1])}><ChevronLeft /></Button><Button size="icon" variant="primary" disabled={!sourceUrl || !selectedMoment} onClick={togglePlayback}>{isPlaying ? <Pause /> : <Play />}</Button><Button size="icon" disabled={selectedIndex < 0 || selectedIndex >= moments.length - 1} onClick={() => selectMoment(moments[selectedIndex + 1])}><ChevronRight /></Button><div className="flex overflow-hidden rounded-md border border-white/10">{[1, 2, 4].map((rate) => <button key={rate} type="button" className={`h-9 px-2 text-xs transition ${playbackRate === rate ? "bg-cyan-300 text-slate-950" : "bg-white/[.04] text-slate-300 hover:bg-white/[.1]"}`} onClick={() => changePlaybackRate(rate)}>{rate}×</button>)}</div><VideoAudioToggle soundEnabled={soundEnabled} onChange={setSoundEnabled}/></div><span className="font-mono text-sm text-slate-300">{formatPreciseTime(currentTime)} {continuous ? "· continuous playback" : ""}</span></div>
      </Panel></div>
      <div className="relative min-h-48 xl:min-h-0"><Panel className="overflow-y-auto p-3 xl:absolute xl:inset-0">{!selectedMoment ? <p className="text-sm text-slate-400">Select a clip.</p> : <>
        <div className="grid grid-cols-2 gap-2">{availableSubmoments.map((type) => <div key={type.id} draggable={!reorderingTypes} onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", type.id); setDraggingTypeId(type.id); }} onDragEnd={() => { setDraggingTypeId(null); setDragOverTypeId(null); }} onDragOver={(event) => { if (!draggingTypeId || draggingTypeId === type.id) return; event.preventDefault(); event.dataTransfer.dropEffect = "move"; setDragOverTypeId(type.id); }} onDragLeave={() => setDragOverTypeId((current) => current === type.id ? null : current)} onDrop={(event) => { event.preventDefault(); const sourceId = draggingTypeId || event.dataTransfer.getData("text/plain"); if (sourceId) void reorderTypes(sourceId, type.id); }} className={cn("rounded-md transition", dragOverTypeId === type.id && "ring-2 ring-cyan-300 bg-cyan-300/10", draggingTypeId === type.id && "opacity-45")}><Button size="sm" className="w-full cursor-grab justify-start active:cursor-grabbing" variant={pendingType?.id === type.id ? "primary" : "secondary"} onClick={() => chooseType(type)}><GripVertical size={13} className="shrink-0 text-slate-500"/><span className="min-w-0 flex-1 truncate text-center">{type.name}</span></Button></div>)}</div>
        {pendingType && <div className="mt-3 border-t border-white/10 pt-3"><p className="mb-2 text-xs text-slate-400">The submoment will be saved at {formatPreciseTime(currentTime)}.</p><Button className="w-full" variant="primary" disabled={saving} onClick={() => void saveSubmoment()}><Check size={16} />{saving ? "Saving…" : `Save ${pendingType.name}`}</Button></div>}
        <div className="mt-3 border-t border-white/10 pt-3"><div className="mb-1 flex justify-between"><FieldLabel>Saved</FieldLabel><span className="text-xs text-slate-500">{selectedMoment.subMoments.length}</span></div>{selectedMoment.subMoments.map((sub) => <div key={sub.id} className="border-b border-white/[.06] py-1.5"><div className="flex min-w-0 items-center"><Badge className="px-1.5 py-0.5 text-[11px]">{sub.subMomentType.name}</Badge><span className="ml-2 text-[10px] text-slate-500">{sub.timeSeconds === null ? "—" : formatPreciseTime(sub.timeSeconds)}</span></div><div className="mt-1 flex flex-wrap items-center justify-end gap-1"><OutcomeButtons compact value={displayOutcome(sub.outcome, perspective)} onChange={(outcome) => void toggleSubmomentOutcome(sub, outcome)} /><Button size="sm" variant="secondary" className="h-6 px-1.5 text-[10px]" onClick={() => editSubmoment(sub)}><Pencil size={11} />Edit</Button><Button size="sm" variant="danger" className="h-6 px-1.5 text-[10px]" onClick={() => void deleteSubmoment(sub.id)}><Trash2 size={11} />Delete</Button></div></div>)}</div>
      </>}</Panel></div>
    </div>
    <Panel className="shrink-0 p-2">
      <div className="flex items-center justify-between gap-3"><p className="text-sm text-slate-300">Manage submoment buttons</p><Button size="sm" variant="primary" onClick={openNewType}><Plus size={14} />Add submoment</Button></div>
      <div className="mt-3 grid max-h-[5rem] grid-flow-col grid-rows-2 auto-cols-[minmax(15rem,1fr)] gap-2 overflow-x-auto pb-1">{availableSubmoments.map((type) => <div key={type.id} draggable={!reorderingTypes} onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", type.id); setDraggingTypeId(type.id); }} onDragEnd={() => { setDraggingTypeId(null); setDragOverTypeId(null); }} onDragOver={(event) => { if (!draggingTypeId || draggingTypeId === type.id) return; event.preventDefault(); event.dataTransfer.dropEffect = "move"; setDragOverTypeId(type.id); }} onDragLeave={() => setDragOverTypeId((current) => current === type.id ? null : current)} onDrop={(event) => { event.preventDefault(); const sourceId = draggingTypeId || event.dataTransfer.getData("text/plain"); if (sourceId) void reorderTypes(sourceId, type.id); }} className={`grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto_auto] gap-1 rounded-md transition ${dragOverTypeId === type.id ? "ring-1 ring-cyan-300 bg-cyan-300/10" : ""} ${draggingTypeId === type.id ? "opacity-45" : ""}`}><span className="flex cursor-grab items-center px-1 text-slate-600 hover:text-cyan-200 active:cursor-grabbing" title="Drag to reorder"><GripVertical size={13}/></span><Button size="sm" className="min-w-0 truncate" title={type.name} variant={pendingType?.id === type.id ? "primary" : "secondary"} onClick={() => chooseType(type)}>{type.name}</Button><Button size="icon" variant="secondary" aria-label={`Edit ${type.name}`} onClick={() => openEditType(type)}><Pencil size={13} /></Button><Button size="icon" variant="danger" aria-label={`Delete ${type.name}`} onClick={() => void deleteType(type)}><Trash2 size={13} /></Button></div>)}</div>
    </Panel>
    {editingMoment ? <MomentEditDialog moment={editingMoment} momentTypes={momentTypeChoices} duration={videoRef.current?.duration || match.video?.durationSeconds || 0} onPreview={(start) => { if (videoRef.current) { videoRef.current.currentTime = start; void videoRef.current.play(); } }} onSave={updateMoment} onClose={() => setEditingMoment(null)} /> : null}
    {editingSubmoment && selectedMoment ? <SubmomentEditDialog submoment={editingSubmoment} submomentTypes={availableSubmoments.some((type) => type.id === editingSubmoment.subMomentTypeId) ? availableSubmoments : [editingSubmoment.subMomentType, ...availableSubmoments]} momentStart={selectedMoment.startTimeSeconds} momentEnd={selectedMoment.endTimeSeconds} currentTime={currentTime} onSave={saveEditedSubmoment} onClose={() => setEditingSubmoment(null)} /> : null}
    {cloudLibraryOpen ? <CloudVideoLibrary assets={cloudAssets} loading={cloudLoading} error={cloudError} attachingAssetId={attachingAssetId} onRetry={() => void loadCloudLibrary()} onClose={() => { if (!attachingAssetId) setCloudLibraryOpen(false); }} onSelect={(asset) => void selectCloudVideo(asset)} /> : null}
  </div>;
}

function createUniqueSubMomentCode(prefix: string, name: string, existingTypes: SubMomentTypeRecord[]) {
  const normalizedName = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase() || "SUBMOMENT";
  const baseCode = `${prefix}_${normalizedName}`;
  const existingCodes = new Set(existingTypes.map((type) => type.code.toUpperCase()));
  let code = baseCode;
  let suffix = 2;
  while (existingCodes.has(code)) {
    code = `${baseCode}_${suffix}`;
    suffix += 1;
  }
  return code;
}
