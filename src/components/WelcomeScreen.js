import { useState } from 'react';
import { Alert, Linking, Platform, Pressable, SafeAreaView, ScrollView, StyleSheet, View } from 'react-native';

import { currentValues, saveKeys } from '../config/env';
import { LANGUAGES } from '../config/languages';
import { saveSettings } from '../config/settings';
import { pickLanguage } from '../config/settingsModel';
import { defaultLocale, t } from '../i18n';
import LanguageFlags from '../i18n/LanguageFlags';
import { Text, TextInput } from '../i18n/Text';
import { cardShadow, palette, themedStyles } from '../theme';
import { topInset } from '../theme/insets';
import { ONBOARDING_SERVICES, onboardingBlocker, onboardingService } from '../utils/onboarding';
import Icon from './Icon';
import { Select } from './ui';

/**
 * First launch: three questions (which service, its key, which languages) instead of the whole settings form.
 * @param {(settings) => void} props.onDone      called with the saved settings
 * @param {() => void} props.onAllSettings       open the full form instead
 */
export default function WelcomeScreen({ settings, onDone, onAllSettings, onPreviewLang }) {
  const c = palette();
  const [values, setValues] = useState(currentValues());
  // Nothing chosen yet (the default service is the one with five fields to fill in): start on the simplest one.
  const [strategy, setStrategy] = useState(() => {
    const untouched = settings.strategy === 'classic' && !onboardingService('classic').keys.some((k) => currentValues()[k.name]);
    return untouched ? ONBOARDING_SERVICES[0].id : onboardingService(settings.strategy).id;
  });
  const [languages, setLanguages] = useState(settings.languages);
  const [uiLang, setUiLang] = useState(settings.uiLang ?? defaultLocale());
  const [saving, setSaving] = useState(false);
  const service = onboardingService(strategy);
  const blocker = onboardingBlocker(strategy, languages, values);
  const options = Object.entries(LANGUAGES).map(([code, lang]) => ({ id: code, label: `${lang.flag}  ${lang.label}` }));

  const start = async () => {
    setSaving(true);
    let saved;
    try {
      await saveKeys(values);
      saved = await saveSettings({ ...settings, ...service.settings, strategy, languages, uiLang });
    } catch (error) {
      Alert.alert(t('Enregistrement impossible'), String(error?.message ?? error));
    } finally {
      setSaving(false);
    }
    if (saved) onDone(saved);
  };

  return (
    <SafeAreaView style={styles.root}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>Bienvenue</Text>
        <Text style={styles.lead}>Trois choix, et vous pouvez traduire une conversation en face à face.</Text>
        <LanguageFlags
          value={uiLang}
          onChange={(code) => {
            setUiLang(code);
            onPreviewLang?.(code);
          }}
          style={styles.flags}
        />

        <Step n="1" title="Quel service de traduction ?" />
        {ONBOARDING_SERVICES.map((s) => {
          const on = s.id === strategy;
          return (
            <Pressable key={s.id} style={[styles.service, on && styles.serviceOn]} onPress={() => setStrategy(s.id)} accessibilityRole="radio" accessibilityState={{ selected: on }}>
              <View style={[styles.radio, on && styles.radioOn]}>{on && <Icon name="check" size={14} color={c.onAccent} stroke={2.6} />}</View>
              <View style={styles.serviceText}>
                <View style={styles.serviceHead}>
                  <Text style={styles.serviceTitle}>{s.title}</Text>
                  {!!s.badge && <Text style={styles.badge}>{s.badge}</Text>}
                </View>
                <Text style={styles.serviceSub}>{s.text}</Text>
              </View>
            </Pressable>
          );
        })}

        <Step n="2" title={service.keys.length > 1 ? 'Vos clés' : 'Votre clé'} />
        <Text style={styles.note}>{Platform.OS === 'web' ? "La clé est gardée dans ce navigateur, sans chiffrement : n'utilisez pas un appareil partagé." : "La clé reste sur ce téléphone, dans son stockage protégé. Elle n'est envoyée qu'au service choisi."}</Text>
        {service.keys.map((k) => (
          <View key={k.name}>
            <View style={styles.keyHead}>
              <Text style={styles.label}>{k.label}</Text>
              {!!k.url && (
                <Pressable onPress={() => Linking.openURL(k.url).catch(() => {})} hitSlop={10} accessibilityRole="link">
                  <Text style={styles.link}>Obtenir une clé</Text>
                </Pressable>
              )}
            </View>
            <TextInput
              style={styles.input}
              value={values[k.name] ?? ''}
              onChangeText={(text) => setValues((v) => ({ ...v, [k.name]: text }))}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry={!k.plain}
              accessibilityLabel={t(k.label)}
              placeholderTextColor={c.placeholder}
              placeholder={k.plain ? '' : 'Collez la clé ici'}
            />
          </View>
        ))}

        <Step n="3" title="Quelles langues ?" />
        <View style={styles.pair}>
          <View style={styles.pairSide}>
            <Text style={styles.label}>Vous</Text>
            <Select value={languages.A} options={options} onChange={(code) => setLanguages((l) => pickLanguage(l, 'A', code))} />
          </View>
          <View style={styles.pairSide}>
            <Text style={styles.label}>Votre interlocuteur</Text>
            <Select value={languages.B} options={options} onChange={(code) => setLanguages((l) => pickLanguage(l, 'B', code))} />
          </View>
        </View>

        <Pressable onPress={onAllSettings} hitSlop={10} style={styles.all} accessibilityRole="button">
          <Text style={styles.link}>Voir tous les réglages</Text>
        </Pressable>
      </ScrollView>
      <View style={styles.footer}>
        {!!blocker && <Text style={styles.blocker}>{t(blocker.key, blocker.vars && Object.fromEntries(Object.entries(blocker.vars).map(([k, v]) => [k, t(v)])))}</Text>}
        <Pressable style={[styles.button, (blocker || saving) && styles.disabled]} disabled={!!blocker || saving} onPress={start} accessibilityRole="button">
          <Text style={styles.buttonText}>Commencer</Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

function Step({ n, title }) {
  return (
    <View style={styles.step}>
      <View style={styles.stepDot}>
        <Text style={styles.stepNum}>{n}</Text>
      </View>
      <Text style={styles.stepTitle}>{title}</Text>
    </View>
  );
}

const styles = themedStyles((c) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.bg },
  content: { padding: 20, paddingTop: topInset(48), paddingBottom: 24 },
  title: { color: c.text, fontSize: 34, fontWeight: '700', letterSpacing: -0.8 },
  lead: { color: c.textMuted, fontSize: 16, marginTop: 8, lineHeight: 22 },
  flags: { marginTop: 14 },
  step: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 28, marginBottom: 10 },
  stepDot: { width: 26, height: 26, borderRadius: 13, backgroundColor: c.accentSoft, alignItems: 'center', justifyContent: 'center' },
  stepNum: { color: c.accent, fontSize: 14, fontWeight: '700' },
  stepTitle: { color: c.text, fontSize: 19, fontWeight: '700', letterSpacing: -0.3, flex: 1 },
  service: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: c.surface, borderWidth: 1, borderColor: c.border, borderRadius: 16, padding: 14, marginTop: 8, ...cardShadow(c) },
  serviceOn: { borderColor: c.accent, backgroundColor: c.accentSoft },
  radio: { width: 22, height: 22, borderRadius: 11, borderWidth: 1.5, borderColor: c.textFaint, alignItems: 'center', justifyContent: 'center' },
  radioOn: { backgroundColor: c.accent, borderColor: c.accent },
  serviceText: { flex: 1 },
  serviceHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  serviceTitle: { color: c.text, fontSize: 17, fontWeight: '600' },
  badge: { color: c.onAccent, backgroundColor: c.accent, fontSize: 11, fontWeight: '700', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, overflow: 'hidden' },
  serviceSub: { color: c.textMuted, fontSize: 14, marginTop: 2, lineHeight: 19 },
  note: { color: c.textMuted, fontSize: 14, lineHeight: 19 },
  keyHead: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12, marginTop: 16, marginBottom: 8 },
  label: { color: c.textSoft, fontSize: 13, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.5, flexShrink: 1 },
  link: { color: c.accent, fontSize: 15, fontWeight: '600' },
  input: { backgroundColor: c.inset, borderWidth: StyleSheet.hairlineWidth, borderColor: c.border, color: c.text, borderRadius: 14, padding: 14, fontSize: 16 },
  pair: { flexDirection: 'row', gap: 12 },
  pairSide: { flex: 1, gap: 8 },
  all: { alignSelf: 'center', marginTop: 28, padding: 6 },
  footer: { padding: 16, paddingTop: 10, borderTopWidth: 1, borderTopColor: c.border, backgroundColor: c.bg, gap: 8 },
  blocker: { color: c.textMuted, fontSize: 14, textAlign: 'center' },
  button: { backgroundColor: c.accent, borderRadius: 999, padding: 16, alignItems: 'center' },
  disabled: { opacity: 0.4 },
  buttonText: { color: c.onAccent, fontSize: 17, fontWeight: '700' },
}));
