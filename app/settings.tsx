// Smart Pharmacy ERP — Settings Screen
import React, { useState, useEffect } from 'react';
import { View, Text, TextInput, TouchableOpacity, ScrollView, Switch, Image } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '@/contexts/ThemeContext';
import { getSetting, setSetting, getOpeningBalance, addOpeningBalance, flushDatabaseWrites } from '@/services/database';
import { getSharedSupabaseClient } from '@/template/core/client';
import { CloudSyncError, getSyncStatus, syncNow, type SyncStatus } from '@/services/cloud-sync';
import { useAlert } from '@/template';
import { PinSetup } from '@/components/ui';
import { usePermissions } from '@/hooks/usePermissions';
import * as ImagePicker from 'expo-image-picker';
import * as SecureStore from 'expo-secure-store';
import * as Print from 'expo-print';
import NetInfo from '@react-native-community/netinfo';

function escapePrintText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export default function SettingsScreen() {
  const { theme, mode, toggleTheme } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { showAlert } = useAlert();
  const { can } = usePermissions();

  const [pharmacyName, setPharmacyName] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [pharmacyPhone, setPharmacyPhone] = useState('');
  const [pharmacyAddress, setPharmacyAddress] = useState('');
  const [pharmacyLogoUri, setPharmacyLogoUri] = useState<string | null>(null);
  const [currency, setCurrency] = useState('ريال يمني');
  const [currencySymbol, setCurrencySymbol] = useState('ر.ي');
  const [pinEnabled, setPinEnabled] = useState(false);
  const [showPinSetup, setShowPinSetup] = useState(false);
  const [pinAction, setPinAction] = useState<'set' | 'change' | 'disable'>('set');
  const [saved, setSaved] = useState(false);
  const [openingBalance, setOpeningBalance] = useState('');
  const [openingBalanceTotal, setOpeningBalanceTotal] = useState(0);
  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState('');
  const [isOnline, setIsOnline] = useState<boolean | null>(null);

  /** The shared Supabase client, or undefined when Supabase is not
   * configured on this device (getSharedSupabaseClient throws then). */
  const getSyncClient = () => {
    try {
      return getSharedSupabaseClient();
    } catch {
      return undefined;
    }
  };

  const refreshSyncStatus = async () => {
    try {
      setSyncStatus(await getSyncStatus({ client: getSyncClient() }));
    } catch {
      setSyncStatus(null);
    }
  };

  const handleSyncNow = async () => {
    const net = await NetInfo.fetch().catch(() => null);
    if (net && net.isConnected === false) {
      setIsOnline(false);
      setSyncMessage('غير متصل بالإنترنت: تبقى التغييرات المعلّقة محفوظة على الجهاز وتُزامن عند عودة الاتصال.');
      return;
    }
    const client = getSyncClient();
    if (!client) {
      setSyncMessage('المزامنة غير مهيأة على هذا الجهاز: أضف بيانات Supabase ثم أعد المحاولة.');
      return;
    }
    setSyncing(true);
    setSyncMessage('');
    try {
      const result = await syncNow({ client });
      const parts = [`رُفعت ${result.pushed} تغييرات`, `سُحبت ${result.pulled} صفوف`];
      if (result.conflictsResolved > 0) parts.push(`حُلّت ${result.conflictsResolved} تعارضات`);
      if (result.deletedApplied > 0) parts.push(`طُبّقت ${result.deletedApplied} عمليات حذف`);
      setSyncMessage(result.errors.length > 0
        ? `${parts.join('، ')}. تنبيه: ${result.errors[0]}`
        : `تمت المزامنة: ${parts.join('، ')}.`);
    } catch (error: any) {
      setSyncMessage(error instanceof CloudSyncError
        ? error.message
        : (error?.message || 'تعذرت المزامنة. تحقق من الإنترنت ثم أعد المحاولة.'));
    } finally {
      setSyncing(false);
      void refreshSyncStatus();
    }
  };

  const syncStateLabel = !syncStatus
    ? 'غير مهيأة'
    : !syncStatus.configured
      ? 'غير مهيأة'
      : !syncStatus.signedIn
        ? 'غير مسجّل الدخول'
        : syncStatus.hasPharmacy === false
          ? 'الحساب غير مرتبط بصيدلية'
          : 'جاهز';

  useEffect(() => {
    setPharmacyName(getSetting('pharmacy_name') || '');
    setOwnerName(getSetting('owner_name') || '');
    setPharmacyPhone(getSetting('pharmacy_phone') || '');
    setPharmacyAddress(getSetting('pharmacy_address') || '');
    setPharmacyLogoUri(getSetting('pharmacy_logo_uri') || null);
    setCurrency(getSetting('currency') || 'ريال يمني');
    setCurrencySymbol(getSetting('currency_symbol') || 'ر.ي');
    setPinEnabled(getSetting('pin_enabled') === 'true');
    setOpeningBalanceTotal(getOpeningBalance());
    SecureStore.getItemAsync('gemini_api_key').then(value => setGeminiApiKey(value || '')).catch(() => undefined);
    void refreshSyncStatus();
    const unsubscribeNet = NetInfo.addEventListener(state => {
      setIsOnline(state.isConnected === null ? null : state.isConnected && state.isInternetReachable !== false);
    });
    return unsubscribeNet;
  }, []);

  const handleSave = async () => {
    setSetting('pharmacy_name', pharmacyName.trim());
    setSetting('owner_name', ownerName.trim());
    setSetting('pharmacy_phone', pharmacyPhone.trim());
    setSetting('pharmacy_address', pharmacyAddress.trim());
    setSetting('pharmacy_logo_uri', pharmacyLogoUri || '');
    setSetting('currency', currency.trim());
    setSetting('currency_symbol', currencySymbol.trim());
    try {
      if (geminiApiKey.trim()) await SecureStore.setItemAsync('gemini_api_key', geminiApiKey.trim());
      else await SecureStore.deleteItemAsync('gemini_api_key');
      await flushDatabaseWrites();
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
      showAlert('تم', 'تم حفظ الإعدادات على هذا الجهاز');
    } catch {
      showAlert('تعذر تأكيد الحفظ', 'لم يتم تأكيد حفظ الإعدادات على الجهاز. حاول مرة أخرى.');
    }
  };

  const choosePharmacyLogo = async () => {
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'], allowsEditing: true, aspect: [1, 1], quality: 0.65, base64: true,
    });
    if (!result.canceled && result.assets[0]?.uri) {
      const asset = result.assets[0];
      // Store a self-contained image so print HTML can render it without a device file path.
      setPharmacyLogoUri(asset.base64 ? `data:${asset.mimeType || 'image/jpeg'};base64,${asset.base64}` : asset.uri);
    }
  };

  const handleLocalPrintTest = async () => {
    const logo = pharmacyLogoUri && pharmacyLogoUri.startsWith('data:image/')
      ? '<img alt="logo" src="' + escapePrintText(pharmacyLogoUri) + '" style="max-width:110px;max-height:90px;object-fit:contain" />'
      : '';
    const html = '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>body{font-family:Arial,sans-serif;padding:24px;color:#172b4d}header{text-align:center;border-bottom:2px solid #00875a;padding-bottom:16px}h1{font-size:22px;margin:8px}p{margin:5px 0}.sample{margin-top:28px;border:1px solid #ddd;padding:16px;border-radius:8px}</style></head><body><header>' + logo + '<h1>' + escapePrintText(pharmacyName || 'الصيدلية') + '</h1><p>' + escapePrintText(pharmacyPhone) + '</p><p>' + escapePrintText(pharmacyAddress) + '</p></header><section class="sample"><h2>اختبار الطباعة المحلية</h2><p>هذا نموذج تجريبي للتحقق من فتح نافذة الطباعة في أندرويد.</p><p>التاريخ: ' + escapePrintText(new Date().toLocaleString('ar')) + '</p></section></body></html>';
    try {
      await Print.printAsync({ html });
    } catch (error: any) {
      showAlert('تعذرت الطباعة المحلية', error?.message || 'تحقق من خدمة الطباعة في أندرويد.');
    }
  };

  const handleOpeningBalance = () => {
    const amount = parseFloat(openingBalance);
    if (!Number.isFinite(amount) || amount <= 0) { showAlert('تنبيه', 'أدخل مبلغاً صحيحاً أكبر من صفر'); return; }
    addOpeningBalance(amount);
    setOpeningBalance('');
    setOpeningBalanceTotal(getOpeningBalance());
    showAlert('تم', 'تم تسجيل الرصيد الافتتاحي في الصندوق');
  };

  const handlePinToggle = (val: boolean) => {
    if (val) {
      setPinAction('set');
      setShowPinSetup(true);
    } else {
      // Disabling requires verifying the current PIN first, via PinSetup
      // in 'disable' mode, instead of disabling directly from an alert.
      setPinAction('disable');
      setShowPinSetup(true);
    }
  };

  const handlePinComplete = (pin: string | null) => {
    if (pin === null) {
      setSetting('pin_code', '');
      setSetting('pin_enabled', 'false');
      setPinEnabled(false);
      setShowPinSetup(false);
      showAlert('تم', 'تم تعطيل قفل PIN');
    } else {
      setSetting('pin_code', pin);
      setSetting('pin_enabled', 'true');
      setPinEnabled(true);
      setShowPinSetup(false);
      showAlert('تم', 'تم تفعيل قفل PIN');
    }
  };

  const inputStyle = { height: 46, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border, paddingHorizontal: 12, fontSize: 14, textAlign: 'right' as const, backgroundColor: theme.colors.surface, color: theme.colors.textPrimary };
  const labelStyle = { fontSize: 12, fontWeight: '600' as const, color: theme.colors.textSecondary, textAlign: 'right' as const, marginBottom: 6 };

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
      <View style={{ backgroundColor: theme.colors.primary, paddingTop: insets.top + 10, paddingBottom: 14, paddingHorizontal: 14 }}>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
          <TouchableOpacity onPress={handleSave} style={{ backgroundColor: 'rgba(255,255,255,0.2)', borderRadius: 8, paddingHorizontal: 14, paddingVertical: 7 }}>
            <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '700' }}>حفظ</Text>
          </TouchableOpacity>
          <Text style={{ fontSize: 17, fontWeight: '700', color: '#FFFFFF' }}>الإعدادات</Text>
          <TouchableOpacity onPress={() => router.back()}>
            <MaterialIcons name="close" size={22} color="#FFFFFF" />
          </TouchableOpacity>
        </View>
      </View>

      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ padding: 14, paddingBottom: 40 }}>

        {/* Pharmacy Info */}
        <Text style={{ fontSize: 13, fontWeight: '700', color: theme.colors.textPrimary, textAlign: 'right', marginBottom: 12, borderRightWidth: 3, borderRightColor: theme.colors.primary, paddingRight: 8 }}>معلومات الصيدلية</Text>
        <View style={{ backgroundColor: theme.colors.surface, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, padding: 14, marginBottom: 14 }}>
          <Text style={labelStyle}>اسم الصيدلية</Text>
          <TextInput style={[inputStyle, { marginBottom: 12 }]} value={pharmacyName} onChangeText={setPharmacyName} placeholder="صيدلية الشفاء" placeholderTextColor={theme.colors.textTertiary} />
          <Text style={labelStyle}>اسم المالك</Text>
          <TextInput style={[inputStyle, { marginBottom: 12 }]} value={ownerName} onChangeText={setOwnerName} placeholder="الاسم الكامل" placeholderTextColor={theme.colors.textTertiary} />
          <Text style={labelStyle}>رقم هاتف الصيدلية</Text>
          <TextInput style={[inputStyle, { marginBottom: 12 }]} value={pharmacyPhone} onChangeText={setPharmacyPhone} keyboardType="phone-pad" placeholder="رقم التواصل" placeholderTextColor={theme.colors.textTertiary} />
          <Text style={labelStyle}>عنوان الصيدلية</Text>
          <TextInput style={[inputStyle, { marginBottom: 12 }]} value={pharmacyAddress} onChangeText={setPharmacyAddress} placeholder="المدينة والشارع" placeholderTextColor={theme.colors.textTertiary} />
          <Text style={labelStyle}>شعار الصيدلية</Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 12 }}>
            <TouchableOpacity onPress={choosePharmacyLogo} style={{ backgroundColor: theme.colors.surfaceAlt, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <MaterialIcons name="photo-library" size={18} color={theme.colors.primary} />
              <Text style={{ color: theme.colors.primary, fontSize: 12, fontWeight: '700' }}>{pharmacyLogoUri ? 'تغيير الشعار' : 'اختيار شعار'}</Text>
            </TouchableOpacity>
            {pharmacyLogoUri ? <Image source={{ uri: pharmacyLogoUri }} style={{ width: 58, height: 58, borderRadius: 8 }} resizeMode="contain" /> : <View style={{ width: 58, height: 58, borderRadius: 8, backgroundColor: theme.colors.surfaceAlt, alignItems: 'center', justifyContent: 'center' }}><MaterialIcons name="local-pharmacy" size={26} color={theme.colors.textTertiary} /></View>}
          </View>
          <TouchableOpacity onPress={() => { void handleLocalPrintTest(); }} style={{ marginBottom: 12, borderWidth: 1, borderColor: theme.colors.primary, borderRadius: 9, padding: 12, flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 8 }}>
            <MaterialIcons name="print" size={18} color={theme.colors.primary} />
            <Text style={{ color: theme.colors.primary, fontWeight: '800' }}>اختبار الطباعة المحلية</Text>
          </TouchableOpacity>
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <View style={{ flex: 1 }}>
              <Text style={labelStyle}>رمز العملة</Text>
              <TextInput style={inputStyle} value={currencySymbol} onChangeText={setCurrencySymbol} placeholder="ر.ي" placeholderTextColor={theme.colors.textTertiary} />
            </View>
            <View style={{ flex: 2 }}>
              <Text style={labelStyle}>العملة</Text>
              <TextInput style={inputStyle} value={currency} onChangeText={setCurrency} placeholder="ريال يمني" placeholderTextColor={theme.colors.textTertiary} />
            </View>
          </View>
        </View>

        <Text style={{ fontSize: 13, fontWeight: '700', color: theme.colors.textPrimary, textAlign: 'right', marginBottom: 12, borderRightWidth: 3, borderRightColor: theme.colors.primary, paddingRight: 8 }}>الرصيد الافتتاحي</Text>
        <View style={{ backgroundColor: theme.colors.surface, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, padding: 14, marginBottom: 14 }}>
          <Text style={{ fontSize: 12, color: theme.colors.textSecondary, textAlign: 'right', marginBottom: 8 }}>الإجمالي المسجل: {openingBalanceTotal.toFixed(2)} {currencySymbol}</Text>
          <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
            <TouchableOpacity onPress={handleOpeningBalance} style={{ backgroundColor: theme.colors.primary, borderRadius: 8, paddingHorizontal: 13, paddingVertical: 12 }}><Text style={{ color: '#FFFFFF', fontWeight: '700' }}>إضافة</Text></TouchableOpacity>
            <TextInput style={[inputStyle, { flex: 1 }]} value={openingBalance} onChangeText={setOpeningBalance} keyboardType="decimal-pad" placeholder="مبلغ جديد" placeholderTextColor={theme.colors.textTertiary} />
          </View>
        </View>

        {/* Theme */}
        <Text style={{ fontSize: 13, fontWeight: '700', color: theme.colors.textPrimary, textAlign: 'right', marginBottom: 12, borderRightWidth: 3, borderRightColor: theme.colors.primary, paddingRight: 8 }}>المظهر</Text>
        <View style={{ backgroundColor: theme.colors.surface, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, padding: 14, marginBottom: 14 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <Switch value={mode === 'dark'} onValueChange={toggleTheme} trackColor={{ true: theme.colors.primary }} />
            <Text style={{ fontSize: 14, color: theme.colors.textPrimary }}>الوضع الداكن</Text>
          </View>
        </View>

        {/* Security */}
        <Text style={{ fontSize: 13, fontWeight: '700', color: theme.colors.textPrimary, textAlign: 'right', marginBottom: 12, borderRightWidth: 3, borderRightColor: theme.colors.primary, paddingRight: 8 }}>الأمان</Text>
        <View style={{ backgroundColor: theme.colors.surface, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, padding: 14, marginBottom: 14 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: pinEnabled ? 14 : 0 }}>
            <Switch value={pinEnabled} onValueChange={handlePinToggle} trackColor={{ true: theme.colors.primary }} />
            <Text style={{ fontSize: 14, color: theme.colors.textPrimary }}>قفل PIN عند بدء التشغيل</Text>
          </View>
          {pinEnabled && (
            <TouchableOpacity
              onPress={() => { setPinAction('change'); setShowPinSetup(true); }}
              style={{ backgroundColor: theme.colors.primaryLight, borderRadius: 8, padding: 12, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}
            >
              <MaterialIcons name="chevron-left" size={18} color={theme.colors.primary} />
              <Text style={{ fontSize: 14, color: theme.colors.primary, fontWeight: '600' }}>تغيير رمز PIN</Text>
            </TouchableOpacity>
          )}
        </View>

        {/* Cloud sync (manual) */}
        <Text style={{ fontSize: 13, fontWeight: '700', color: theme.colors.textPrimary, textAlign: 'right', marginBottom: 12, borderRightWidth: 3, borderRightColor: theme.colors.primary, paddingRight: 8 }}>المزامنة السحابية</Text>
        <View style={{ backgroundColor: theme.colors.surface, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, padding: 14, marginBottom: 14 }}>
          <Text style={{ fontSize: 14, color: theme.colors.textPrimary, textAlign: 'right', marginBottom: 6 }}>الحالة: {syncStateLabel}</Text>
          <Text style={{ fontSize: 12, fontWeight: '700', color: isOnline === false ? '#B3261E' : theme.colors.textSecondary, textAlign: 'right', marginBottom: 6 }}>
            الاتصال: {isOnline === null ? 'جارٍ التحقق…' : isOnline ? 'متصل بالإنترنت' : 'غير متصل — العمل المحلي مستمر والتغييرات محفوظة'}
          </Text>
          {syncStatus?.lastError ? <Text style={{ fontSize: 12, color: '#B3261E', textAlign: 'right', marginBottom: 6 }}>آخر خطأ مزامنة: {syncStatus.lastError}</Text> : null}
          <Text style={{ fontSize: 12, color: theme.colors.textSecondary, textAlign: 'right', marginBottom: 6 }}>
            آخر مزامنة: {syncStatus?.lastSyncAt ? new Date(syncStatus.lastSyncAt).toLocaleString('ar') : 'لم تتم مزامنة بعد'}
          </Text>
          <Text style={{ fontSize: 12, color: theme.colors.textSecondary, textAlign: 'right', marginBottom: 12 }}>
            التغييرات المعلّقة: {syncStatus?.pending ?? '—'}
          </Text>
          <TouchableOpacity
            onPress={() => { void handleSyncNow(); }}
            disabled={syncing || isOnline === false}
            style={{ backgroundColor: theme.colors.primary, borderRadius: 8, padding: 12, alignItems: 'center', opacity: syncing || isOnline === false ? 0.5 : 1 }}
          >
            <Text style={{ color: '#FFFFFF', fontWeight: '800' }}>{syncing ? 'جارٍ المزامنة…' : 'مزامنة الآن'}</Text>
          </TouchableOpacity>
          {syncMessage ? <Text style={{ fontSize: 12, color: theme.colors.textSecondary, textAlign: 'right', marginTop: 10, lineHeight: 18 }}>{syncMessage}</Text> : null}
          <Text style={{ fontSize: 11, color: theme.colors.textTertiary, textAlign: 'right', marginTop: 10, lineHeight: 17 }}>
            مزامنة يدوية فقط: ارفع تغييراتك ثم اسحب تغييرات الأجهزة الأخرى. عند التعارض يفوز أحدث تعديل على مستوى الصف كاملاً.
          </Text>
        </View>

        {/* Navigation */}
        <Text style={{ fontSize: 13, fontWeight: '700', color: theme.colors.textPrimary, textAlign: 'right', marginBottom: 12, borderRightWidth: 3, borderRightColor: theme.colors.primary, paddingRight: 8 }}>الأدوات</Text>
        <View style={{ backgroundColor: theme.colors.surface, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, overflow: 'hidden', marginBottom: 14 }}>
          {[
            { label: 'النسخ الاحتياطي', icon: 'backup', route: '/backup', color: '#00875A', permission: 'system.backup' },
            { label: 'سجل التدقيق', icon: 'history', route: '/audit-log', color: '#172B4D', permission: 'system.audit' },
            { label: 'المستخدمون والصلاحيات', icon: 'manage-accounts', route: '/users', color: '#0052CC', permission: 'system.users' },
            { label: 'فحص البيانات والنقل المحلي', icon: 'build-circle', route: '/system-tools', color: '#6554C0' },
            { label: 'النقل المباشر عبر Wi-Fi', icon: 'swap-horiz', route: '/local-transfer', color: '#00875A' },
            // Hiding is only a UI hint; the services enforce these permissions for real.
          ].filter(item => !item.permission || can(item.permission)).map((item, i) => (
            <TouchableOpacity key={item.label} onPress={() => router.push(item.route as any)} style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 14, borderBottomWidth: i < 4 ? 1 : 0, borderBottomColor: theme.colors.divider }}>
              <MaterialIcons name="chevron-left" size={18} color={theme.colors.textTertiary} />
              <Text style={{ flex: 1, fontSize: 14, color: theme.colors.textPrimary, textAlign: 'right', marginHorizontal: 10 }}>{item.label}</Text>
              <View style={{ width: 34, height: 34, borderRadius: 8, backgroundColor: item.color + '18', alignItems: 'center', justifyContent: 'center' }}>
                <MaterialIcons name={item.icon as any} size={18} color={item.color} />
              </View>
            </TouchableOpacity>
          ))}
        </View>

        <Text style={{ fontSize: 13, fontWeight: '700', color: theme.colors.textPrimary, textAlign: 'right', marginBottom: 12, borderRightWidth: 3, borderRightColor: theme.colors.primary, paddingRight: 8 }}>المساعد الذكي وقراءة الفواتير</Text>
        <View style={{ backgroundColor: theme.colors.surface, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, padding: 14, marginBottom: 14 }}>
          <Text style={labelStyle}>مفتاح Gemini API (اختياري)</Text>
          <TextInput style={[inputStyle, { marginBottom: 8 }]} value={geminiApiKey} onChangeText={setGeminiApiKey} placeholder="أدخل مفتاح API لتفعيل OCR" placeholderTextColor={theme.colors.textTertiary} autoCapitalize="none" autoCorrect={false} secureTextEntry />
          <Text style={{ color: theme.colors.textTertiary, fontSize: 11, textAlign: 'right', lineHeight: 17 }}>يُحفظ في التخزين الآمن للجهاز ولا يدخل في النسخ الاحتياطية. استخدام Gemini يتطلب اتصال إنترنت وحصة API متاحة؛ قيّد المفتاح في Google AI Studio ولا تضع مفتاحاً حساساً مشتركاً على أجهزة متعددة.</Text>
        </View>

        {/* App Info */}
        <View style={{ alignItems: 'center', padding: 16 }}>
          <MaterialIcons name="local-pharmacy" size={32} color={theme.colors.primary} />
          <Text style={{ fontSize: 16, fontWeight: '700', color: theme.colors.textPrimary, marginTop: 8 }}>صيدلية ذكية</Text>
          <Text style={{ fontSize: 12, color: theme.colors.textTertiary, marginTop: 4 }}>الإصدار 1.0.0 — نظام ERP للصيدليات</Text>
        </View>
      </ScrollView>

      {showPinSetup && (
        <PinSetup
          visible={showPinSetup}
          mode={pinAction}
          currentPin={getSetting('pin_code') || undefined}
          onComplete={handlePinComplete}
          onCancel={() => setShowPinSetup(false)}
        />
      )}
    </View>
  );
}
