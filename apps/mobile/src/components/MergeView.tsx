import type { ChangePart, ConflictResolution } from '@reviewr/merge';
import {
  createReconciliation,
  dismissOrphan,
  isResolved,
  keepEarlierChoice,
  recompute,
  resolutionText,
  resolveConflict,
  type ConflictEntry,
  type Reconciliation,
} from '@reviewr/reconcile';
import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View, type TextStyle } from 'react-native';
import { ToolbarButton } from '@/components/ToolbarButton';
import {
  changedAgain,
  conflictCard,
  conflictKey,
  handEditStart,
  mergeFooter,
  paragraphs,
  sideNames,
  type ScreenLock,
} from '@/lib/mergeScreen';
import { type Theme, useTheme } from '@/lib/theme';

type Side = 'mine' | 'theirs' | 'both';

/**
 * How a side's text is drawn. Not by colour alone: this device's text is underlined, removed or not, the other
 * device's is not; text removed is struck through. Text both devices changed the same way has no tint.
 */
const sideStyle = (theme: Theme, side: Side, removed = false): TextStyle => ({
  backgroundColor: side === 'mine' ? theme.mineTint : side === 'theirs' ? theme.theirsTint : undefined,
  color: removed ? theme.muted : theme.text,
  textDecorationLine:
    side === 'mine' ? (removed ? 'underline line-through' : 'underline') : removed ? 'line-through' : 'none',
  textDecorationColor: side === 'mine' ? theme.accent : undefined,
});

/** One side's edit of a passage: what it removed, then what it added. */
const Edit = ({ side, removed, added }: { side: Side; removed: string; added: string }) => {
  const theme = useTheme();
  return (
    <>
      {removed !== '' && <Text style={sideStyle(theme, side, true)}>{removed}</Text>}
      {added !== '' && <Text style={sideStyle(theme, side)}>{added}</Text>}
    </>
  );
};

/**
 * A merged text confirmed earlier that did not get saved: shown until the writer retries or discards it. The one place
 * that says why it stopped, and, in the merge screen, that the choices are frozen meanwhile.
 */
export const PendingMerge = ({
  text,
  reason,
  frozenChoices = false,
  busy,
  onRetry,
  onDismiss,
}: {
  text: string;
  /** Why it was not saved, said as a sentence. */
  reason: string;
  frozenChoices?: boolean;
  busy: boolean;
  onRetry: () => void;
  onDismiss: () => void;
}) => {
  const theme = useTheme();
  return (
    <View accessibilityRole="alert" style={[styles.card, { borderColor: theme.accent, backgroundColor: theme.card }]}>
      <Text style={{ color: theme.text }}>
        {reason} Retry it as it is, or copy what you need, then discard it.
        {frozenChoices && ' Until then, the choices below cannot be changed.'}
      </Text>
      <Text selectable style={[styles.prose, { color: theme.text }]}>
        {text}
      </Text>
      <View style={styles.row}>
        <ToolbarButton label="Discard merged text" text="Discard" disabled={busy} onPress={onDismiss} />
        <ToolbarButton label="Retry with this text" text="Retry" kind="primary" disabled={busy} onPress={onRetry} />
      </View>
    </View>
  );
};

export interface MergeViewProps {
  /** The text both sides started from, this device's text, and the other device's (merged again when it changes). */
  base: string;
  mine: string;
  theirs: string;
  /** A confirmation runs: every choice, Cancel and Confirm are frozen until it ends. */
  busy: boolean;
  /**
   * The merged text of a confirmation that stopped, and why: it must be retried or discarded before a new one, and the
   * choices are frozen meanwhile, as Retry sends that text, not what the screen shows.
   */
  pending?: { text: string; reason: string; onRetry: () => void; onDismiss: () => void };
  /**
   * The document was deleted elsewhere: the screen stays, frozen, so that what exists only here (a hand edit) can still
   * be copied, until the writer closes it.
   */
  gone?: boolean;
  /** Receives the merged text. Nothing is applied before. */
  onConfirm: (text: string) => void;
  onCancel: () => void;
}

/**
 * The merge of a draft conflict, on the model of `@reviewr/reconcile`, as the web's reconciliation view: the merged
 * text in reading order, the changes that don't overlap applied and attributed, each conflict marked where it is and
 * followed by its choices.
 */
export const MergeView = ({ base, mine, theirs, busy, pending, gone = false, onConfirm, onCancel }: MergeViewProps) => {
  const theme = useTheme();
  const [state, setState] = useState<Reconciliation>(() => createReconciliation(base, mine, theirs));
  // A newer text of the other device merges again during render, keeping what the writer did (see `recompute`).
  if (state.base !== base || state.mine !== mine || state.theirs !== theirs) {
    setState(recompute(state, base, mine, theirs));
  }
  const lock = { busy, pending: pending !== undefined, gone };
  const footer = mergeFooter(state, lock);
  const frozen = busy || lock.pending || gone;

  return (
    <View style={styles.container}>
      <ScrollView
        contentContainerStyle={styles.scroll}
        keyboardShouldPersistTaps="handled"
        // iOS: the hand-edit field scrolls above the keyboard. Android resizes the window (`softwareKeyboardLayoutMode`).
        automaticallyAdjustKeyboardInsets
      >
        <Text style={[styles.heading, { color: theme.text }]}>Both versions changed</Text>
        <Text style={{ color: theme.muted }}>
          Changes that don’t overlap are already applied. Where they do, choose what to keep. Nothing is saved until you
          confirm.
        </Text>
        <View style={styles.legend}>
          {(['mine', 'theirs', 'both'] as const).map((side) => (
            <Text key={side} style={{ color: theme.muted }}>
              <Text style={[styles.legendName, { color: theme.text }]}>
                {side === 'both' ? 'Both devices' : sideNames[side]}{' '}
              </Text>
              {side !== 'both' && (
                <>
                  <Text style={sideStyle(theme, side)}>{side === 'mine' ? 'underlined' : 'highlighted'}</Text>{' '}
                </>
              )}
              <Text style={sideStyle(theme, side, true)}>removed</Text>
            </Text>
          ))}
        </View>

        {gone && (
          <Text
            accessibilityRole="alert"
            style={[styles.banner, { backgroundColor: theme.warning, color: theme.danger }]}
          >
            This document was deleted elsewhere: nothing here can be saved. Copy what you need, then close this screen:
            the texts this phone holds are listed there.
          </Text>
        )}
        {/* While a merged text waits, its card says why it stopped: one message, where the writer acts. */}
        {changedAgain(state) && pending === undefined && !gone && (
          <Text
            accessibilityRole="alert"
            style={[styles.banner, { backgroundColor: theme.warning, color: theme.text }]}
          >
            The other device changed the text again while you were merging. The passages marked “Changed again” need
            another look.
          </Text>
        )}
        {pending !== undefined && <PendingMerge {...pending} frozenChoices busy={busy} />}
        {state.orphans.map((orphan, index) => (
          <View key={index} style={[styles.card, { borderColor: theme.border, backgroundColor: theme.card }]}>
            <Text style={{ color: theme.muted }}>
              You wrote this by hand for a passage that changed again and no longer exists as such. Copy what you need
              into a passage below, then dismiss it.
            </Text>
            <Text selectable style={[styles.prose, { color: theme.text }]}>
              {orphan}
            </Text>
            <ToolbarButton
              label="Dismiss this hand-written text"
              text="Dismiss"
              disabled={frozen}
              onPress={() => setState(dismissOrphan(state, index))}
            />
          </View>
        ))}

        {paragraphs(state).map(({ runs, conflicts }, key) =>
          runs.length === 0 ? (
            // A blank line of the text: the gaps around it and its own height make one line.
            <View key={key} style={styles.blankLine} />
          ) : (
            <View key={key} style={styles.paragraph}>
              <Text selectable style={[styles.prose, { color: theme.text }]}>
                {runs.map((run, i) =>
                  run.kind === 'text' ? (
                    run.text
                  ) : run.kind === 'change' ? (
                    <Change key={i} part={run.part} />
                  ) : (
                    <ConflictMark key={i} index={run.index} entry={state.conflicts[run.index]} />
                  ),
                )}
              </Text>
              {conflicts.map((index) => {
                const entry = state.conflicts[index];
                return (
                  entry !== undefined && (
                    <ConflictChoices
                      key={conflictKey(entry)}
                      state={state}
                      index={index}
                      lock={lock}
                      onResolve={(resolution) => setState(resolveConflict(state, index, resolution))}
                      onKeepEarlier={() => setState(keepEarlierChoice(state, index))}
                    />
                  )
                );
              })}
            </View>
          ),
        )}
      </ScrollView>

      <View style={[styles.footer, { borderColor: theme.border, backgroundColor: theme.background }]}>
        <Text accessibilityLiveRegion="polite" style={[styles.status, { color: theme.muted }]}>
          {footer.status}
        </Text>
        <ToolbarButton
          label={gone ? 'Close' : 'Cancel'}
          text={gone ? 'Close' : 'Cancel'}
          disabled={busy}
          onPress={onCancel}
        />
        <ToolbarButton
          label="Confirm"
          text={busy ? 'Saving…' : 'Confirm'}
          kind="primary"
          disabled={footer.text === undefined}
          onPress={() => footer.text !== undefined && onConfirm(footer.text)}
        />
      </View>
    </View>
  );
};

/** A change already applied, in its side's style. A change both sides made shows what it removed, untinted. */
const Change = ({ part }: { part: ChangePart }) => <Edit side={part.kind} removed={part.base} added={part.text} />;

/** A conflict in the running text: its number, then each side's text, or the text chosen once it is resolved. */
const ConflictMark = ({ index, entry }: { index: number; entry?: ConflictEntry }) => {
  const theme = useTheme();
  if (entry === undefined) return null;
  const { part, resolution } = entry;
  const resolved = isResolved(entry) && resolution !== undefined;
  const chosen = resolved ? resolutionText(part, resolution) : '';
  return (
    <Text>
      <Text style={[styles.number, { backgroundColor: resolved ? theme.muted : theme.accent }]}> {index + 1} </Text>{' '}
      {resolved ? (
        chosen === '' ? (
          <Text style={{ color: theme.muted, textDecorationLine: 'line-through' }}>{part.base}</Text>
        ) : (
          chosen
        )
      ) : (
        <>
          <Edit side="mine" removed={part.mine === '' ? part.base : ''} added={part.mine} />
          <Text style={{ color: theme.muted }}> / </Text>
          <Edit side="theirs" removed={part.theirs === '' ? part.base : ''} added={part.theirs} />
        </>
      )}
    </Text>
  );
};

interface ConflictChoicesProps {
  state: Reconciliation;
  index: number;
  lock: ScreenLock;
  onResolve: (resolution: ConflictResolution) => void;
  onKeepEarlier: () => void;
}

/** The choices of one conflict, after the paragraph that holds it: each side's text to tap, both, or a hand edit. */
const ConflictChoices = ({ state, index, lock, onResolve, onKeepEarlier }: ConflictChoicesProps) => {
  const theme = useTheme();
  const card = conflictCard(state, index, lock);
  const entry = state.conflicts[index];
  if (card === undefined || entry === undefined) return null;
  const { part } = entry;
  const disabled = !card.editable;

  return (
    <View
      style={[
        styles.card,
        styles.conflict,
        { borderColor: theme.border, borderLeftColor: card.resolved ? theme.border : theme.accent },
        { backgroundColor: theme.surface },
      ]}
    >
      <View style={styles.titleRow}>
        <Text style={[styles.title, { color: theme.muted }]}>{card.title.toUpperCase()}</Text>
        {card.resolved && <Text style={[styles.tag, { color: theme.muted }]}>✓ Resolved</Text>}
        {card.recheck && <Text style={[styles.tag, { color: theme.danger }]}>Changed again</Text>}
      </View>
      {(['mine', 'theirs'] as const).map((side) => {
        const chosen = card.chosen === side;
        return (
          <Pressable
            key={side}
            accessibilityRole="button"
            accessibilityLabel={`Keep ${sideNames[side]}: ${part[side] === '' ? 'removes the passage' : part[side]}`}
            accessibilityState={{ selected: chosen, disabled }}
            disabled={disabled}
            onPress={() => onResolve(side)}
            style={({ pressed }) => [
              styles.option,
              {
                borderColor: chosen ? theme.accent : theme.border,
                backgroundColor: pressed ? theme.border : theme.card,
              },
              chosen && styles.optionChosen,
              disabled && styles.disabled,
            ]}
          >
            <Text style={[styles.optionLabel, { color: theme.text }]}>
              {chosen ? '✓ ' : ''}Keep {sideNames[side]}
            </Text>
            <Text style={[styles.optionText, { color: theme.text }]}>
              {part[side] === '' ? (
                <Text style={sideStyle(theme, side, true)}>{part.base}</Text>
              ) : (
                <Text style={sideStyle(theme, side)}>{part[side]}</Text>
              )}
            </Text>
          </Pressable>
        );
      })}
      <View style={styles.row}>
        <ToolbarButton
          label="Keep both"
          text={card.chosen === 'both' ? '✓ Keep both' : 'Keep both'}
          kind={card.chosen === 'both' ? 'primary' : 'neutral'}
          selected={card.chosen === 'both'}
          disabled={disabled}
          onPress={() => onResolve('both')}
        />
        <ToolbarButton
          label="Edit by hand"
          text={card.chosen === 'edit' ? '✓ Edit by hand' : 'Edit by hand'}
          kind={card.chosen === 'edit' ? 'primary' : 'neutral'}
          selected={card.chosen === 'edit'}
          disabled={disabled}
          onPress={() => onResolve(handEditStart(entry))}
        />
      </View>
      {card.recheck && (
        <Text style={{ color: theme.text }}>
          The other device changed this passage again. Your earlier choice is kept: check it before confirming.
        </Text>
      )}
      {card.keepEarlier && (
        <ToolbarButton
          label="Keep my earlier choice"
          text="Keep my earlier choice"
          disabled={disabled}
          onPress={onKeepEarlier}
        />
      )}
      {card.edit !== undefined && (
        <View style={styles.editField}>
          <Text style={{ color: theme.muted }}>{card.edit.label}</Text>
          {!card.editable && !lock.busy ? (
            // Frozen until the writer acts: read-only, and selectable to copy (a read-only field may not be).
            <Text
              selectable
              accessibilityLabel={card.edit.label}
              style={[
                styles.input,
                styles.prose,
                { color: theme.muted, borderColor: theme.border, backgroundColor: theme.card },
              ]}
            >
              {card.edit.value}
            </Text>
          ) : (
            <TextInput
              accessibilityLabel={card.edit.label}
              style={[
                styles.input,
                styles.prose,
                { color: theme.text, borderColor: theme.border, backgroundColor: theme.card },
                !card.editable && styles.disabled,
              ]}
              value={card.edit.value}
              editable={card.editable}
              multiline
              textAlignVertical="top"
              onChangeText={(edit) => onResolve({ edit })}
            />
          )}
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1 },
  scroll: { padding: 16, gap: 14 },
  heading: { fontSize: 22, fontWeight: '700' },
  legend: { gap: 4 },
  legendName: { fontWeight: '600' },
  banner: { padding: 12, borderRadius: 8, overflow: 'hidden' },
  prose: { fontSize: 18, lineHeight: 28, fontFamily: 'serif' },
  paragraph: { gap: 12 },
  blankLine: { height: 14 },
  number: { color: '#fff', fontWeight: '700', fontSize: 13, fontFamily: undefined },
  card: { gap: 10, padding: 12, borderWidth: StyleSheet.hairlineWidth, borderRadius: 8 },
  conflict: { borderLeftWidth: 4 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  title: { fontSize: 13, fontWeight: '700', letterSpacing: 0.6, flexShrink: 1 },
  tag: { fontSize: 13, fontWeight: '600' },
  option: { minHeight: 44, gap: 4, paddingHorizontal: 12, paddingVertical: 10, borderWidth: 1, borderRadius: 8 },
  optionChosen: { borderWidth: 2 },
  optionLabel: { fontSize: 15, fontWeight: '600' },
  optionText: { fontSize: 17, lineHeight: 26, fontFamily: 'serif' },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 4 },
  editField: { gap: 6 },
  input: { minHeight: 88, padding: 10, borderWidth: 1, borderRadius: 8 },
  disabled: { opacity: 0.5 },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 16,
    paddingVertical: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  status: { flex: 1 },
});
