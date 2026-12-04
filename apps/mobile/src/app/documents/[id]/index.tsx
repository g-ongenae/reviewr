import type { AutosaveState } from '@reviewr/autosave';
import type { Stop } from '@reviewr/reconcile';
import type { Document } from '@reviewr/shared';
import { conflictOf, contentMaxLength, describeError, displayTitle, titleMaxLength } from '@reviewr/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { MergeView, PendingMerge } from '@/components/MergeView';
import { ToolbarActions, ToolbarButton } from '@/components/ToolbarButton';
import { ChevronIcon, HistoryIcon, SaveIcon, StatsIcon, TrashIcon } from '@/components/ToolbarIcons';
import { VersionNameInput } from '@/components/VersionNameInput';
import { WritingStatsPanel } from '@/components/WritingStats';
import { api, inlineError, queryKeys } from '@/lib/api';
import { draftsOf, fetchDocument, localCopyOf } from '@/lib/appDrafts';
import { askToDelete, type SeenPair } from '@/lib/askToDelete';
import { heldTexts, isGone, shownDocument, textMoved, type HiddenText } from '@/lib/drafts';
import type { LocalCopy } from '@/lib/localCopy';
import { pendingMerge } from '@/lib/mergeScreen';
import type { TitleState } from '@/lib/title';
import { useTheme } from '@/lib/theme';
import { createVersionName } from '@/lib/versionName';
import { useWritingBaselines } from '@/lib/writingBaselines';
import { useWritingStatsPanel } from '@/lib/writingStatsPanel';

export default function DocumentScreen() {
  const theme = useTheme();
  const queryClient = useQueryClient();
  const { id } = useLocalSearchParams<{ id: string }>();
  const document = useQuery({ queryKey: queryKeys.document(id), queryFn: () => fetchDocument(queryClient, id) });

  // A read that fails (deleted elsewhere, server down) keeps showing a text the app holds for the document.
  const shown = shownDocument(draftsOf(queryClient), id, document.data);
  if (shown !== undefined) {
    return <Editor key={shown.id} document={shown} />;
  }
  if (document.isPending) {
    return <ActivityIndicator style={styles.message} color={theme.accent} />;
  }
  const message = inlineError(document.error);
  return message === undefined ? (
    <Text style={[styles.message, { color: theme.muted }]}>This document will open as soon as the server is back.</Text>
  ) : (
    <Text style={[styles.message, { color: theme.danger }]}>{message}</Text>
  );
}

/** What the status line says about the text: whether it is on the server, and whether it differs from the last version. */
const textStatus = (state: AutosaveState, revision: number, changedSinceVersion: boolean): string => {
  switch (state.status) {
    case 'unsaved':
      return 'Unsaved changes';
    case 'saving':
      return 'Saving…';
    case 'retrying':
      return 'Not saved · retrying';
    case 'conflict':
      return 'Not saved · changed elsewhere';
    case 'rejected':
      return 'Not saved';
    case 'saved':
      if (revision === 0) return 'Draft saved · no version yet';
      return changedSinceVersion ? `Draft saved · changed since revision ${revision}` : `Saved · revision ${revision}`;
  }
};

const titleStatus = (state: TitleState): string => {
  switch (state.status) {
    case 'refused':
      return 'Title not saved';
    case 'retrying':
      return 'Title not saved · retrying';
    case 'saving':
      return 'Saving title…';
    default:
      return 'Unsaved changes';
  }
};

/** Why "Save version" created no version, when the draft itself was saved. */
const versionError = (error: unknown): string => {
  if (error === textMoved || conflictOf(error)?.code === 'draft_conflict') {
    return 'The version was not saved: the text changed while it was being saved. Your text is saved as a draft.';
  }
  const detail = inlineError(error);
  return `The version could not be saved${detail ? ` (${detail})` : ''}. Your text is saved as a draft: try again.`;
};

/** Why "Keep mine" or a merge did not save the text. */
const stopText = (stop: Stop, merged: boolean): string => {
  const yours = merged ? 'your merged text' : 'yours';
  switch (stop.reason) {
    case 'moved':
      return `The other device changed the text again, so ${yours} was not saved.`;
    case 'failed': {
      const error = inlineError(stop.error);
      return `${merged ? 'Your merged text' : 'Your text'} could not be saved${error ? ` (${error})` : ''}.`;
    }
    case 'changed':
      return `Your text changed meanwhile, so ${yours} was not saved.`;
  }
};

/** What a text listed above the editor is, and what the writer can do with it. */
const heldLabel = ({ text, side, discardable }: HiddenText, gone: boolean, theirs: string | undefined): string => {
  const what =
    side === 'merged'
      ? 'Your merged text, not saved.'
      : side === 'mine'
        ? gone
          ? 'An earlier text of yours.'
          : 'An earlier text of yours, in no version yet. “Keep mine” keeps it as a version.'
        : text !== theirs
          ? gone
            ? 'An earlier text from the other device.'
            : 'An earlier text from the other device, in no version yet. “Keep mine” keeps it as a version.'
          : gone
            ? 'The other device’s text.'
            : 'The other device’s text. “Keep mine” keeps it as a version, then saves yours.';
  // Once the document is gone, its versions went with it: this phone holds the only copy.
  const copy = gone ? ' This phone holds the only copy: copy what you need.' : '';
  return `${what}${copy}${discardable && !gone ? ' Copy what you need if you discard it.' : ''}`;
};

const noCopy = { subscribe: () => () => undefined, failure: () => undefined, dismissed: () => true };

/**
 * Whether to tell the writer, once, that the phone could not confirm a copy of the latest changes (its storage is full,
 * or stopped answering, or this build cannot open it). Nothing else changes: typing goes on, and the text is still saved to the
 * server.
 */
const useLocalCopyNotice = (copy: Pick<LocalCopy, 'subscribe' | 'failure' | 'dismissed'> = noCopy) => {
  const failure = useSyncExternalStore(copy.subscribe, copy.failure);
  const dismissed = useSyncExternalStore(copy.subscribe, copy.dismissed);
  return dismissed ? undefined : failure;
};

const Editor = ({ document }: { document: Document }) => {
  const theme = useTheme();
  const queryClient = useQueryClient();
  const drafts = draftsOf(queryClient);
  // The entry outlives the screen: what was typed just before leaving is still saved.
  const [entry] = useState(() => drafts.open(document));
  const { autosave, session, title } = entry;
  const state = useSyncExternalStore(autosave.subscribe, autosave.getSnapshot);
  const titleState = useSyncExternalStore(title.subscribe, title.getSnapshot);
  const sessionState = useSyncExternalStore(session.subscribe, session.getSnapshot);
  useEffect(() => drafts.hold(document.id), [drafts, document.id]);
  // A newer draft read from the server goes to the machine, which never replaces unsaved text with it.
  useEffect(() => drafts.read(document), [drafts, document]);

  const { content } = state;
  const changedSinceVersion = content !== document.content;
  const busy = sessionState.running;
  /**
   * Whether a read or a request answered that the document was deleted elsewhere: nothing can be saved or merged any
   * more. Its own store, as the read that finds it may change nothing else this screen hears.
   */
  const { gone } = useSyncExternalStore(entry.recovery.subscribe, entry.recovery.getSnapshot);
  /** The other device's text of a conflict and the texts "Keep mine" holds: none is in the text field. */
  const hidden = heldTexts(entry);
  const [showStats, toggleStats] = useWritingStatsPanel();
  const baselines = useWritingBaselines(document, showStats);
  const copy = localCopyOf(queryClient);
  const copyFailure = useLocalCopyNotice(copy);

  /**
   * Whether the merge screen is open. It takes the place of the title and the text, so the text cannot change under
   * it; once the conflict is resolved, the text comes back.
   */
  const [merging, setMerging] = useState(false);
  // Not on a deletion: the screen may hold a hand edit found nowhere else, and stays, frozen, until the writer closes it.
  if (merging && state.status !== 'conflict') setMerging(false);
  /** The merged text of a merge that stopped, until it is retried or discarded. */
  const pending = pendingMerge(sessionState, state, { action: entry.action, gone });
  const pendingReason =
    sessionState.stop === undefined ? 'Your merged text was not saved.' : stopText(sessionState.stop, true);
  const retryMerge = (text: string) => void drafts.merge(document.id, text);

  const [versionName] = useState(createVersionName);
  const nameField = useSyncExternalStore(versionName.subscribe, versionName.getSnapshot);
  const saveVersion = useMutation({
    mutationFn: () =>
      versionName.save(
        (name) => drafts.saveVersion(document.id, document.revision, name),
        async (saved) => (await api.getRevision(saved.id, saved.revision)).name,
      ),
  });

  /**
   * Deletes the document with the pair this screen showed when the confirmation opened (see `askToDelete`). Until the
   * answer, the text, the title and "Save version" are frozen.
   */
  const remove = useMutation({
    mutationFn: (seen: SeenPair) => api.deleteDocument(document.id, seen),
    onSuccess: async () => {
      drafts.discard(document.id);
      queryClient.removeQueries({ queryKey: queryKeys.document(document.id) });
      await queryClient.invalidateQueries({ queryKey: queryKeys.documents, exact: true });
      router.back();
    },
    onError: (error) => {
      // Deleted elsewhere meanwhile: a definitive answer, which the notice and the list of texts then show.
      if (isGone(error)) return drafts.markGone(document.id);
      const message = inlineError(error);
      if (message !== undefined) Alert.alert('Could not delete', message);
      // Changed elsewhere: read it again. A newer draft goes to the autosave, which never replaces unsaved text with it.
      if (conflictOf(error)?.code === 'document_changed') {
        void queryClient.invalidateQueries({ queryKey: queryKeys.document(document.id), exact: true });
        void queryClient.invalidateQueries({ queryKey: queryKeys.revisions(document.id) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.documents, exact: true });
      }
    },
  });
  const frozen = remove.isPending;

  const confirmDelete = () =>
    askToDelete(
      { state, revision: document.revision, writing: saveVersion.isPending || busy },
      (onConfirm) =>
        Alert.alert('Delete document?', 'This also deletes its whole history.', [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Delete', style: 'destructive', onPress: onConfirm },
        ]),
      (seen) => remove.mutate(seen),
      (message) => Alert.alert('Could not delete', message),
    );

  const canSave =
    !frozen &&
    changedSinceVersion &&
    !saveVersion.isPending &&
    !busy &&
    state.status !== 'conflict' &&
    state.status !== 'rejected' &&
    !gone;
  const saved = state.status === 'saved' && titleState.status === 'saved' && !saveVersion.isPending;
  const status = gone
    ? 'Not saved · deleted elsewhere'
    : saveVersion.isPending
      ? 'Saving version…'
      : state.status !== 'saved' || titleState.status === 'saved'
        ? textStatus(state, document.revision, changedSinceVersion)
        : titleStatus(titleState);

  /** What the notice above the text says, and whether it offers "Merge" and "Keep mine". */
  let notice: { text: string; error?: boolean; merge?: boolean; keepMine?: boolean } | undefined;
  if (merging) {
    // The merge screen says what happens there: its footer while saving, the merged text's card after a stop, its
    // banner on a deletion. Nothing else, not an earlier "Save version" error.
    notice = undefined;
  } else if (gone || (state.status === 'rejected' && state.permanent)) {
    notice = {
      text: 'This document was deleted elsewhere: your text is no longer saved. Copy it before leaving.',
      error: true,
    };
  } else if (state.status === 'rejected') {
    notice = {
      text: `The server refused this text (${describeError(state.error)}). Change it to save again.`,
      error: true,
    };
  } else if (state.status === 'conflict') {
    const { stop } = sessionState;
    const merged = entry.action === 'merge';
    // A stopped merged text waits to be retried or discarded, with its reason: "Keep mine" would replace it.
    const actions = { merge: true, keepMine: pending === undefined };
    notice = busy
      ? {
          text: merged
            ? 'Keeping both texts as versions, then saving the merged text…'
            : 'Keeping the other device’s text as a version, then saving yours…',
        }
      : pending !== undefined
        ? { text: 'This text was also changed on another device. Your text is still here.', ...actions }
        : stop !== undefined
          ? {
              text: `${stopText(stop, merged)} Your text is still here.`,
              error: stop.reason === 'failed',
              ...actions,
            }
          : {
              text: 'This text was also changed on another device. “Merge” lets you choose what to keep from both. “Keep mine” keeps the other text as a version in the history, then saves yours.',
              ...actions,
            };
  } else if (saveVersion.isError) {
    notice = { text: versionError(saveVersion.error), error: true };
  }

  return (
    <View style={styles.container}>
      <Stack.Screen
        options={{
          headerRight: () => (
            <ToolbarActions>
              <ToolbarButton
                label={showStats === true ? 'Hide writing stats' : 'Show writing stats'}
                icon={StatsIcon}
                // While the stored choice is read, no panel is drawn: the toggle offers to show it.
                expanded={showStats === true}
                onPress={toggleStats}
              />
              <ToolbarButton
                label="History"
                icon={HistoryIcon}
                onPress={() => router.push({ pathname: '/documents/[id]/history', params: { id: document.id } })}
              />
              <ToolbarButton
                label="Delete"
                icon={TrashIcon}
                kind="danger"
                disabled={remove.isPending}
                onPress={confirmDelete}
              />
              <ToolbarButton
                label="Save version"
                icon={SaveIcon}
                kind="primary"
                disabled={!canSave}
                onPress={() => saveVersion.mutate()}
              />
              <ToolbarButton
                label="Name this version"
                icon={ChevronIcon}
                expanded={nameField.open}
                disabled={frozen || saveVersion.isPending || (!canSave && !nameField.open)}
                onPress={versionName.toggle}
              />
            </ToolbarActions>
          ),
        }}
      />
      <View style={[styles.statusBar, { borderColor: theme.border }]}>
        <Text style={{ color: saved ? theme.muted : theme.accent }}>{status}</Text>
      </View>
      {nameField.open && (
        <View style={styles.versionName}>
          <VersionNameInput
            value={nameField.value}
            onChangeText={versionName.edit}
            placeholder="Name this version (optional)"
            editable={!frozen && !saveVersion.isPending}
            onSubmitEditing={() => {
              if (canSave) saveVersion.mutate();
            }}
          />
          {nameField.unconfirmed === true && (
            <Text accessibilityRole="alert" style={{ color: theme.muted }}>
              Could not confirm the name. Open History to check or edit it.
            </Text>
          )}
        </View>
      )}
      {copyFailure !== undefined && (
        <View accessibilityRole="alert" style={[styles.notice, { backgroundColor: theme.warning }]}>
          <Text style={[styles.noticeTitle, { color: theme.text }]}>Copy on this phone not confirmed</Text>
          <Text style={{ color: theme.text }}>
            {copyFailure === 'quota' ? 'The phone’s storage is full. ' : ''}This phone could not confirm a copy of your
            latest changes. They are still being saved to the server, but could be lost if the app closes before the
            server has them.
          </Text>
          <Pressable style={[styles.noticeButton, { backgroundColor: theme.accent }]} onPress={() => copy?.dismiss()}>
            <Text style={styles.noticeButtonLabel}>OK</Text>
          </Pressable>
        </View>
      )}
      {showStats === true && (
        <WritingStatsPanel
          content={content}
          baseline={baselines.today}
          // No version yet: nothing to compare with.
          lastRevision={
            document.revision === 0 ? undefined : { content: document.content, previous: baselines.lastRevision }
          }
        />
      )}
      {notice !== undefined && (
        <View accessibilityRole="alert" style={[styles.notice, { backgroundColor: theme.warning }]}>
          <Text style={{ color: notice.error === true ? theme.danger : theme.text }}>{notice.text}</Text>
          {(notice.merge === true || notice.keepMine === true) && (
            <View style={styles.noticeActions}>
              {notice.merge === true && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: frozen }}
                  style={[styles.noticeButton, { backgroundColor: theme.accent }]}
                  disabled={frozen}
                  onPress={() => {
                    // An earlier "Save version" error would come back once the merge is done: it is out of date.
                    saveVersion.reset();
                    setMerging(true);
                  }}
                >
                  <Text style={styles.noticeButtonLabel}>Merge</Text>
                </Pressable>
              )}
              {notice.keepMine === true && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: frozen }}
                  style={[styles.noticeButton, { backgroundColor: theme.accent }]}
                  // Off while a delete is pending, as the text: a conflict a read brings then waits for the answer.
                  disabled={frozen}
                  onPress={() => void drafts.keepMine(document.id)}
                >
                  <Text style={styles.noticeButtonLabel}>Keep mine</Text>
                </Pressable>
              )}
            </View>
          )}
        </View>
      )}
      {merging && state.status === 'conflict' ? (
        <MergeView
          base={state.base.content}
          mine={content}
          theirs={state.server.content}
          busy={busy || frozen}
          gone={gone}
          pending={
            pending === undefined
              ? undefined
              : {
                  text: pending,
                  reason: pendingReason,
                  onRetry: () => retryMerge(pending),
                  onDismiss: session.dismissResult,
                }
          }
          onConfirm={(text) => retryMerge(text)}
          onCancel={() => setMerging(false)}
        />
      ) : (
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          {pending !== undefined && (
            <PendingMerge
              text={pending}
              reason={pendingReason}
              busy={busy || frozen}
              onRetry={() => retryMerge(pending)}
              onDismiss={session.dismissResult}
            />
          )}
          {hidden.map((held) => (
            <View key={held.text} style={[styles.held, { borderColor: theme.border }]}>
              <Text style={{ color: theme.muted }}>
                {heldLabel(held, gone, state.status === 'conflict' ? state.server.content : undefined)}
              </Text>
              <Text selectable style={{ color: theme.text }}>
                {held.text}
              </Text>
              {held.discardable && (
                <Pressable
                  accessibilityRole="button"
                  hitSlop={8}
                  onPress={() =>
                    gone
                      ? entry.recovery.discard(held.text)
                      : held.side === 'merged'
                        ? session.dismissResult()
                        : session.discardText(held.text)
                  }
                >
                  <Text style={{ color: theme.danger }}>Discard</Text>
                </Pressable>
              )}
            </View>
          ))}
          <TextInput
            style={[styles.titleInput, { color: theme.text }]}
            editable={!frozen}
            placeholder={displayTitle({ title: undefined, createdAt: document.createdAt })}
            placeholderTextColor={theme.muted}
            value={titleState.value}
            maxLength={titleMaxLength}
            onChangeText={title.edit}
            onBlur={title.blur}
          />
          <TextInput
            style={[styles.contentInput, { color: theme.text }]}
            placeholder="Start writing…"
            placeholderTextColor={theme.muted}
            value={content}
            maxLength={contentMaxLength}
            // Read-only while "Keep mine" runs: it saves the text it was given.
            editable={!busy && !frozen}
            onChangeText={autosave.edit}
            multiline
            scrollEnabled={false}
            textAlignVertical="top"
          />
        </ScrollView>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1 },
  message: { padding: 24, textAlign: 'center' },
  statusBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  versionName: { paddingHorizontal: 16, paddingVertical: 8, gap: 8 },
  notice: { paddingHorizontal: 16, paddingVertical: 12, gap: 10 },
  noticeTitle: { fontWeight: '600' },
  noticeActions: { flexDirection: 'row', gap: 10 },
  noticeButton: {
    alignSelf: 'flex-start',
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 6,
  },
  noticeButtonLabel: { color: '#fff', fontWeight: '600' },
  scroll: { padding: 16, flexGrow: 1 },
  held: { gap: 8, padding: 12, marginBottom: 12, borderWidth: StyleSheet.hairlineWidth, borderRadius: 8 },
  titleInput: { fontSize: 26, fontWeight: '700', paddingVertical: 8 },
  contentInput: { flexGrow: 1, minHeight: 300, fontSize: 18, lineHeight: 28, fontFamily: 'serif' },
});
