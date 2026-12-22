import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, FlatList, Pressable, SafeAreaView, ScrollView, StyleSheet, View } from 'react-native';

import { LANGUAGES } from '../config/languages';
import MeetingStore from '../services/MeetingStore';
import EventLog from '../services/EventLog';
import ActiveMeeting from '../services/meetings/ActiveMeeting';
import UsageTracker from '../services/UsageTracker';
import { formatClock, speakerName } from '../utils/diarize';
import { describeError } from '../utils/http';
import { defaultTitle, MULTI } from '../utils/meeting';
import { formatDuration } from '../utils/usage';
import { wavMegabytes } from '../utils/wav';
import MeetingDetail from './MeetingDetail';
import { cardShadow, palette, themedStyles } from '../theme';
import { topInset } from '../theme/insets';
import { Plain as RNText, Text, TextInput } from '../i18n/Text';
import { dateLocale, t } from '../i18n';

const langName = (code) => (code === MULTI ? t('Plusieurs langues') : LANGUAGES[code]?.label ?? code);

/**
 * Meetings: list of recordings, a form to start a new one (title, language, consent reminder), the live recording
 * view, and the detail of a saved meeting (see MeetingDetail).
 */
export default function MeetingsScreen({ settings, onSettingsChange, onClose }) {
  // A recording outlives this screen (see ActiveMeeting): coming back to the tab shows it again, with its Stop / Save buttons.
  const [view, setView] = useState(ActiveMeeting.active ? 'record' : 'list'); // list | new | record | detail
  const [meetings, setMeetings] = useState([]);
  const [current, setCurrent] = useState(null);

  const refresh = useCallback(() => MeetingStore.list().then(setMeetings), []);
  useEffect(() => {
    refresh();
  }, [refresh]);

  const open = async (id) => {
    const meeting = await MeetingStore.load(id);
    if (!meeting) return Alert.alert(t('Réunion introuvable'), t('Cette réunion ne peut plus être lue.'));
    setCurrent(meeting);
    setView('detail');
  };

  if (view === 'detail' && current) {
    return (
      <MeetingDetail
        key={current.id}
        meeting={current}
        settings={settings}
        onSettingsChange={onSettingsChange}
        onBack={() => {
          refresh();
          setView('list');
        }}
        onDeleted={() => {
          refresh();
          setView('list');
        }}
      />
    );
  }
  if (view === 'new') {
    return (
      <NewMeeting
        settings={settings}
        onCancel={() => setView('list')}
        onStarted={() => setView('record')}
      />
    );
  }
  if (view === 'record' && ActiveMeeting.active) {
    return (
      <Recording
        onSaved={(meeting) => {
          refresh();
          setCurrent(meeting);
          setView('detail');
        }}
        onDiscarded={() => {
          refresh();
          setView('list');
        }}
      />
    );
  }

  return (
    <SafeAreaView style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title}>Réunions</Text>
        <Pressable onPress={onClose} hitSlop={12} accessibilityRole="button">
          <Text style={styles.link}>Fermer</Text>
        </Pressable>
      </View>
      <Pressable style={styles.start} onPress={() => setView('new')} accessibilityRole="button">
        <Text style={styles.startText}>● Nouvelle réunion (sans traduction)</Text>
      </Pressable>
      <Text style={styles.tip}>
        Pour transcrire la réunion PENDANT la traduction, touchez « ⏺ Réunion » sur l'écran principal : chaque phrase traduite est gardée ici,
        avec qui a parlé et sa traduction.
      </Text>
      <FlatList
        data={meetings}
        keyExtractor={(m) => m.id}
        contentContainerStyle={styles.list}
        ListEmptyComponent={
          <Text style={styles.empty}>
            Aucune réunion. Enregistrez-en une : transcription par intervenant, puis compte rendu rédigé dans la langue de votre choix.
          </Text>
        }
        renderItem={({ item }) => (
          <Pressable style={styles.item} onPress={() => open(item.id)} accessibilityRole="button">
            <RNText style={styles.itemTitle}>{item.title}</RNText>
            <Text style={styles.itemMeta}>
              {`${new Date(item.createdAt).toLocaleString(dateLocale())} · ${formatDuration(item.durationSec)} · ${item.source === 'translator' ? t('traduction') : langName(item.language)}${item.hasMinutes ? ` · ${t('compte rendu ✓')}` : ''}`}
            </Text>
          </Pressable>
        )}
      />
    </SafeAreaView>
  );
}

function NewMeeting({ settings, onCancel, onStarted }) {
  const [title, setTitle] = useState(defaultTitle());
  const [language, setLanguage] = useState(MULTI);
  const [consent, setConsent] = useState(false);
  const [starting, setStarting] = useState(false);

  const start = async () => {
    setStarting(true);
    try {
      await ActiveMeeting.start({ language, title: title.trim() || defaultTitle(), settings, onUsage: (delta) => UsageTracker.add(delta), onNote: (text) => EventLog.add(`réunion : ${text}`) });
      onStarted();
    } catch (error) {
      setStarting(false);
      Alert.alert(t('Enregistrement impossible'), describeError(error));
    }
  };

  return (
    <SafeAreaView style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title}>Nouvelle réunion</Text>
        <Pressable onPress={onCancel} hitSlop={12} accessibilityRole="button">
          <Text style={styles.link}>Annuler</Text>
        </Pressable>
      </View>
      <ScrollView contentContainerStyle={styles.form} keyboardShouldPersistTaps="handled">
        <Text style={styles.label}>Titre</Text>
        <TextInput style={styles.input} value={title} onChangeText={setTitle} placeholderTextColor={palette().placeholder} />
        <Text style={styles.label}>Langue parlée</Text>
        <View style={styles.chips}>
          <Chip label="🌐 Plusieurs langues" on={language === MULTI} onPress={() => setLanguage(MULTI)} />
          {Object.entries(LANGUAGES).map(([code, l]) => (
            <Chip key={code} label={`${l.flag} ${l.label}`} on={language === code} onPress={() => setLanguage(code)} />
          ))}
        </View>
        <Text style={styles.hint}>
          « Plusieurs langues » suit les changements de langue pendant la réunion (anglais, espagnol, français, allemand, hindi, russe, portugais,
          japonais, italien, néerlandais). Pour une seule langue, choisissez-la : c'est plus précis.
        </Text>
        <Pressable style={[styles.consent, consent && styles.consentOn]} onPress={() => setConsent((c) => !c)} accessibilityRole="checkbox" accessibilityState={{ checked: consent }}>
          <Text style={styles.consentText}>{consent ? '☑' : '☐'}  J'ai prévenu les participants que la réunion est enregistrée et transcrite.</Text>
        </Pressable>
        <Text style={styles.hint}>
          L'audio est gardé sur ce téléphone. Le son est envoyé à Deepgram pour la transcription, et le texte à OpenRouter si vous demandez un
          compte rendu. Posez le téléphone au centre de la table, micro dégagé. L'écran peut s'éteindre : l'enregistrement continue.
        </Text>
        <Pressable style={[styles.start, (!consent || starting) && styles.off]} disabled={!consent || starting} onPress={start} accessibilityRole="button">
          <Text style={styles.startText}>{starting ? t('Démarrage…') : t('● Démarrer l’enregistrement')}</Text>
        </Pressable>
      </ScrollView>
    </SafeAreaView>
  );
}

function Recording({ onSaved, onDiscarded }) {
  const recorder = ActiveMeeting.recorder;
  const [state, setState] = useState(() => ActiveMeeting.state());
  const [saving, setSaving] = useState(false);
  const scroll = useRef(null);

  useEffect(() => {
    const off = ActiveMeeting.subscribe((next) => next && setState(next));
    const t = setInterval(() => ActiveMeeting.active && setState(ActiveMeeting.state()), 1000); // keeps the clock running through silences
    return () => {
      clearInterval(t);
      off();
    };
  }, []);

  const stop = async () => {
    setSaving(true);
    try {
      onSaved(await ActiveMeeting.stop());
    } catch (error) {
      setSaving(false);
      Alert.alert(t('Erreur'), describeError(error));
    }
  };

  const cancel = () =>
    Alert.alert(t('Abandonner cet enregistrement ?'), t('Tout ce qui a été enregistré sera effacé.'), [
      { text: t('Continuer'), style: 'cancel' },
      { text: t('Abandonner'), style: 'destructive', onPress: async () => { await ActiveMeeting.discard(); onDiscarded(); } },
    ]);

  const recent = state.segments.slice(-14);
  return (
    <SafeAreaView style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title} numberOfLines={1}>
          {recorder?.title ?? ''}
        </Text>
        <Pressable onPress={cancel} hitSlop={12} accessibilityRole="button" disabled={saving}>
          <Text style={styles.danger}>Abandonner</Text>
        </Pressable>
      </View>
      <View style={styles.rec}>
        <View style={styles.dot} />
        <Text style={styles.clock}>{formatClock(state.elapsedSec)}</Text>
        <View style={styles.meterTrack}>
          <View style={[styles.meterFill, { width: `${Math.round(state.level * 100)}%` }]} />
        </View>
      </View>
      <Text style={styles.meta}>
        {t('≈ {mb} Mo · transcription en direct : {status}', { mb: Math.round(wavMegabytes(state.elapsedSec)), status: state.liveError ? t('indisponible') : state.liveStatus })}
      </Text>
      {!!state.liveError && <Text style={styles.warn}>{`${state.liveError} — ${t("l'enregistrement continue ; transcrivez-le ensuite avec « Transcription précise ».")}`}</Text>}
      {!!state.writeError && <Text style={styles.warn}>{t("Écriture de l'audio impossible : {err}. Libérez de l'espace.", { err: state.writeError })}</Text>}
      <ScrollView ref={scroll} style={styles.live} contentContainerStyle={{ padding: 16 }} onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: true })}>
        {recent.map((s, i) => (
          <View key={i} style={{ marginBottom: 10 }}>
            <Text style={styles.segHead}>{`${formatClock(s.start)} · ${speakerName({}, s.speaker)}`}</Text>
            <RNText style={styles.segText}>{s.text}</RNText>
          </View>
        ))}
        {!!state.interim && <RNText style={[styles.segText, styles.interim]}>{state.interim}</RNText>}
        {!recent.length && !state.interim && <Text style={styles.hint}>Parlez : le texte apparaît ici (provisoire, les intervenants sont affinés à la fin).</Text>}
      </ScrollView>
      <Pressable style={[styles.stop, saving && styles.off]} onPress={stop} disabled={saving} accessibilityRole="button">
        <Text style={styles.startText}>{saving ? t('Enregistrement du fichier…') : t('■ Terminer et enregistrer')}</Text>
      </Pressable>
    </SafeAreaView>
  );
}

function Chip({ label, on, onPress }) {
  return (
    <Pressable style={[styles.chip, on && styles.chipOn]} onPress={onPress} accessibilityRole="button" accessibilityState={{ selected: on }}>
      <Text style={styles.chipText}>{label}</Text>
    </Pressable>
  );
}

const styles = themedStyles((c) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.bg },
  header: { flexDirection: 'row', alignItems: 'center', gap: 16, padding: 20, paddingTop: topInset(40) },
  title: { flex: 1, color: c.text, fontSize: 34, fontWeight: '700', letterSpacing: -0.8 },
  link: { color: c.link, fontSize: 16 },
  danger: { color: c.danger, fontSize: 16 },
  start: { backgroundColor: c.accent, borderRadius: 999, padding: 16, alignItems: 'center', marginHorizontal: 16, marginVertical: 8 },
  stop: { backgroundColor: c.dangerStrong, borderRadius: 999, padding: 18, alignItems: 'center', margin: 16 },
  startText: { color: c.onAccent, fontSize: 17, fontWeight: '700' },
  off: { opacity: 0.4 },
  list: { padding: 16 },
  empty: { color: c.textMuted, fontSize: 15, margin: 16 },
  tip: { color: c.textMuted, fontSize: 13, marginHorizontal: 20, marginBottom: 4 },
  item: { backgroundColor: c.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: c.border, borderRadius: 18, padding: 16, marginBottom: 10, ...cardShadow(c) },
  itemTitle: { color: c.text, fontSize: 17, fontWeight: '600' },
  itemMeta: { color: c.textMuted, fontSize: 13, marginTop: 4 },
  form: { padding: 16, paddingBottom: 60 },
  label: { color: c.textSoft, fontSize: 14, marginTop: 16, marginBottom: 6 },
  input: { backgroundColor: c.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: c.border, color: c.text, borderRadius: 14, padding: 14, fontSize: 16 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { backgroundColor: c.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: c.border, borderRadius: 999, paddingVertical: 9, paddingHorizontal: 14 },
  chipOn: { backgroundColor: c.chipOn, borderColor: c.accent },
  chipText: { color: c.text, fontSize: 14 },
  hint: { color: c.textMuted, fontSize: 13, marginVertical: 10 },
  consent: { backgroundColor: c.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: c.border, borderRadius: 18, padding: 16, marginTop: 14 },
  consentOn: { backgroundColor: c.successBg },
  consentText: { color: c.text, fontSize: 15 },
  rec: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 20 },
  dot: { width: 14, height: 14, borderRadius: 7, backgroundColor: c.rec },
  clock: { color: c.text, fontSize: 34, fontWeight: '700', fontVariant: ['tabular-nums'] },
  meterTrack: { flex: 1, height: 8, borderRadius: 4, backgroundColor: c.track, overflow: 'hidden' },
  meterFill: { height: 8, backgroundColor: c.success },
  meta: { color: c.textMuted, fontSize: 13, paddingHorizontal: 20, marginTop: 6 },
  warn: { color: c.warn, fontSize: 14, paddingHorizontal: 20, marginTop: 6 },
  live: { flex: 1, backgroundColor: c.panel, marginTop: 10 },
  segHead: { color: c.link, fontSize: 12, fontWeight: '600' },
  segText: { color: c.textBody, fontSize: 16, lineHeight: 22 },
  interim: { color: c.textMuted, fontStyle: 'italic' },
}));
