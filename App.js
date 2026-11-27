import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, BackHandler, Image, Linking, PermissionsAndroid, Platform, StatusBar, StyleSheet, Text, View } from 'react-native';
import Constants from 'expo-constants';
import { WebView } from 'react-native-webview';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { supabase } from './src/supabase';

const employeeAppUrl = process.env.EXPO_PUBLIC_EMPLOYEE_APP_URL || 'https://myhr-cloudflare-rebuild.fruitmaster-myhr.workers.dev/?native=1';
const backendUrl = employeeAppUrl.split('/?')[0].replace(/\/$/, '');
const CLOUDFLARE_MODE = String(process.env.EXPO_PUBLIC_BACKEND_MODE || '').toLowerCase() === 'cloudflare' || /workers\.dev/i.test(employeeAppUrl);
const LOCATION_CHANNEL_ID = 'com.fruitmaster.employee:fruitmaster-background-location-v2';
const APP_VERSION = '1.0.49';
const APK_URL = 'https://raw.githubusercontent.com/yasirshah405-dev/MyHR/main/my-hr.apk';
// The employee is sampled once per hour while attendance is active. The
// immediate check-in reading is still sent so the employer sees a first point
// without waiting for the first background callback.
const LOCATION_INTERVAL_MS = 60 * 60 * 1000;

// Load optional native modules only after the WebView has rendered. This keeps
// a stale/partially installed native module from crashing the app at launch;
// permissions and background services still load when they are needed.
let LocationModule;
let NotificationsModule;
let DeviceModule;
let FileSystemModule;
let SharingModule;
let LocationTaskModule;
let ApplicationModule;
let notificationPermissionRequest;
const NOTIFICATION_TOKEN_RETRY_DELAYS_MS = [1500, 3000, 6000, 10000];
function getLocation() { return LocationModule || (LocationModule = require('expo-location')); }
function getNotifications() { return NotificationsModule || (NotificationsModule = require('expo-notifications')); }
function getDevice() { return DeviceModule || (DeviceModule = require('expo-device')); }
function getFileSystem() { return FileSystemModule || (FileSystemModule = require('expo-file-system/legacy')); }
function getSharing() { return SharingModule || (SharingModule = require('expo-sharing')); }
function getLocationTask() { return LocationTaskModule || (LocationTaskModule = require('./src/locationTask')); }
function getApplication() { return ApplicationModule || (ApplicationModule = require('expo-application')); }

function requestNativeNotificationPermission() {
  if (notificationPermissionRequest) return notificationPermissionRequest;
  notificationPermissionRequest = (async () => {
  const Notifications = getNotifications();
  const Device = getDevice();
  Notifications.setNotificationHandler({
    handleNotification: async () => ({ shouldShowAlert: true, shouldPlaySound: true, shouldSetBadge: true })
  });
  if (!Device.isDevice) throw new Error('Push notifications require a physical Android or iPhone device.');
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync('attendance', {
      name: 'Attendance reminders', importance: Notifications.AndroidImportance.HIGH,
      vibrationPattern: [0, 250, 250, 250], lightColor: '#f28a00', sound: 'default'
    });
  }
  const existing = await Notifications.getPermissionsAsync();
  let status = existing.status;
  if (status !== 'granted') {
    // Request Android 13+ notification permission through the platform
    // permission API so the system Allow / Don't allow dialog opens directly
    // on the app screen. Expo's notification wrapper is retained for iOS and
    // older Android versions.
    if (Platform.OS === 'android' && Platform.Version >= 33 && PermissionsAndroid?.PERMISSIONS?.POST_NOTIFICATIONS) {
      const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
      status = result === PermissionsAndroid.RESULTS.GRANTED ? 'granted' : 'denied';
    } else {
      status = (await Notifications.requestPermissionsAsync()).status;
    }
  }
  if (status !== 'granted') {
    const error = new Error('Allow notifications in phone Settings so employer reminders can reach this phone.');
    error.code = 'notifications-permission';
    throw error;
  }
  return Notifications;
  })().catch((error) => {
    notificationPermissionRequest = null;
    throw error;
  });
  return notificationPermissionRequest;
}

async function registerNativePush(accessToken) {
  if (!String(accessToken || '').trim()) {
    throw permissionError('Sign in to your employee account before enabling notifications.', 'notifications-auth');
  }
  const Notifications = await requestNativeNotificationPermission();
  const projectId = Constants.expoConfig?.extra?.eas?.projectId || Constants.easConfig?.projectId;
  if (!projectId) throw new Error('The native notification project is not configured yet.');
  let tokenResult;
  let lastError;
  for (let attempt = 0; attempt <= NOTIFICATION_TOKEN_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      tokenResult = await Notifications.getExpoPushTokenAsync({ projectId });
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
      const tokenError = String(error && error.message || error);
      const transientFirebaseFailure = /SERVICE_NOT_AVAILABLE|FirebaseInstallations|Internal error/i.test(tokenError);
      if (!transientFirebaseFailure || attempt >= NOTIFICATION_TOKEN_RETRY_DELAYS_MS.length) {
        if (/SERVICE_NOT_AVAILABLE|FirebaseInstallations|Internal error/i.test(tokenError)) {
          throw permissionError('Google Play Services could not create a notification token. Update Google Play Services, enable internet and background data, then tap Retry.', 'notifications-service-unavailable');
        }
        if (/FirebaseApp|FCM|google-services/i.test(tokenError)) {
          throw permissionError('Android push notifications are not configured in this build. HR must add the Firebase Android configuration and rebuild the app.', 'firebase-config');
        }
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, NOTIFICATION_TOKEN_RETRY_DELAYS_MS[attempt]));
    }
  }
  if (lastError || !tokenResult) throw lastError || new Error('Could not create a native notification token.');
  const token = tokenResult && tokenResult.data;
  if (!token) throw new Error('Could not create a native notification token.');
  const response = await fetch(`${backendUrl}/api/native-push-register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ expoPushToken: token, platform: Platform.OS })
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const serverMessage = String(body.error || '');
    const authFailure = response.status === 401 || /authentication required|invalid session|session expired/i.test(serverMessage);
    const error = permissionError(
      authFailure ? 'Sign in to your employee account before enabling notifications.' : (serverMessage || 'Could not register native notifications.'),
      authFailure ? 'notifications-auth' : 'notifications-register'
    );
    error.status = response.status;
    throw error;
  }
  return token;
}

function isNotificationAuthError(error) {
  return Boolean(error && (error.code === 'notifications-auth' || error.status === 401 || /authentication required|invalid session|session expired/i.test(String(error.message || ''))));
}

function permissionError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function ensureLocationPermissions() {
  // Android only presents one runtime permission dialog at a time. Always
  // finish the notification dialog first so it cannot be skipped when the
  // WebView immediately asks for location.
  try { await requestNativeNotificationPermission(); } catch (_) { }
  const Location = getLocation();
  if (Platform.OS === 'android' && !(await Location.hasServicesEnabledAsync())) {
    throw permissionError('Turn on Location Services, then tap Retry live location.', 'location-services');
  }
  let foreground = await Location.getForegroundPermissionsAsync();
  if (foreground.status !== 'granted') foreground = await Location.requestForegroundPermissionsAsync();
  if (foreground.status !== 'granted') {
    throw permissionError('Allow location while using the app so attendance and live location can work.', 'location-permission');
  }
  let background = await Location.getBackgroundPermissionsAsync();
  if (background.status !== 'granted') {
    // Android 11+ opens the system permission screen for “Allow all the time”.
    // Request this only after foreground permission has been granted; Android
    // will otherwise silently refuse the request.
    background = await Location.requestBackgroundPermissionsAsync();
  }
  if (background.status !== 'granted') {
    throw permissionError('Allow “all the time” location in phone Settings so your employer can receive live location when the app is closed.', 'background-location-permission');
  }
}

async function startBackgroundTracking(accessToken) {
  const Location = getLocation();
  const Notifications = getNotifications();
  const { LOCATION_TASK_NAME, sendCurrentLocationPing } = getLocationTask();
  await ensureLocationPermissions();
  if (Platform.OS === 'android') {
    // Android requires a foreground-service notification for continuous
    // background location, but the channel can be made fully silent/hidden.
    // Delete the previous channel first so devices that already created the
    // old MIN channel pick up the hidden setting after this update.
    try { await Notifications.deleteNotificationChannelAsync(LOCATION_CHANNEL_ID); } catch (_) { }
    await Notifications.setNotificationChannelAsync(LOCATION_CHANNEL_ID, {
      name: 'Background service',
      importance: Notifications.AndroidImportance.NONE,
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.SECRET,
      showBadge: false,
      sound: null,
      vibrationPattern: [],
      enableVibrate: false,
      enableLights: false,
      lightColor: '#f28a00'
    });
  }
  const running = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME);
  // Restart an already-running task so an upgraded APK cannot keep the old
  // minute/distance schedule from a previous build.
  if (running) await Location.stopLocationUpdatesAsync(LOCATION_TASK_NAME).catch(() => {});
  await Location.startLocationUpdatesAsync(LOCATION_TASK_NAME, {
    accuracy: Location.Accuracy.Balanced,
    timeInterval: LOCATION_INTERVAL_MS,
    distanceInterval: 0,
    pausesUpdatesAutomatically: false,
    showsBackgroundLocationIndicator: true,
    activityType: Location.ActivityType.AutomotiveNavigation,
    foregroundService: {
      notificationTitle: ' ',
      notificationBody: ' ',
      notificationColor: '#f28a00'
    }
  });
  // Do not wait for Android's first time/distance callback. Send a reading
  // immediately so the employer can verify the employee link and see a
  // location as soon as tracking is enabled.
  let immediatePingError = null;
  let inactive = false;
  try {
    const result = await sendCurrentLocationPing(accessToken);
    inactive = Boolean(result && result.inactive);
  } catch (error) {
    immediatePingError = error;
  }
  return { immediatePingError, inactive };
}

async function stopBackgroundTracking() {
  const Location = getLocation();
  const { LOCATION_TASK_NAME } = getLocationTask();
  if (await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME)) {
    await Location.stopLocationUpdatesAsync(LOCATION_TASK_NAME);
  }
}

export default function App() {
  const [loading, setLoading] = useState(true);
  const [tracking, setTracking] = useState(false);
  const [message, setMessage] = useState('');
  const [permissionIssue, setPermissionIssue] = useState(null);
  const [updateInfo, setUpdateInfo] = useState(null);
  const webViewRef = useRef(null);
  const overlayOpenRef = useRef('');
  const trackingStartedFor = useRef('');
  const nativeLocationActiveRef = useRef(false);
  const nativeSessionRef = useRef(null);
  const webViewLoadingTimerRef = useRef(null);

  const handleWebViewLoadStart = useCallback(() => {
    setLoading(true);
    if (webViewLoadingTimerRef.current) clearTimeout(webViewLoadingTimerRef.current);
    // Never leave the native splash over a usable WebView indefinitely when a
    // service worker or a slow network prevents onLoadEnd from firing.
    webViewLoadingTimerRef.current = setTimeout(() => setLoading(false), 12000);
  }, []);

  const handleWebViewLoadEnd = useCallback(() => {
    if (webViewLoadingTimerRef.current) clearTimeout(webViewLoadingTimerRef.current);
    webViewLoadingTimerRef.current = null;
    setLoading(false);
    // Retry native push registration after the WebView is recreated. The
    // bridge is a no-op until an employee is signed in.
    if (CLOUDFLARE_MODE && webViewRef.current) {
      webViewRef.current.injectJavaScript('window.HRMSSyncNativeSession && window.HRMSSyncNativeSession(); true;');
    }
  }, []);

  const handleWebViewError = useCallback(() => {
    if (webViewLoadingTimerRef.current) clearTimeout(webViewLoadingTimerRef.current);
    webViewLoadingTimerRef.current = null;
    setLoading(false);
  }, []);

  const checkForUpdate = useCallback(async () => {
    try {
      let currentVersion = APP_VERSION;
      try {
        currentVersion = getApplication().nativeApplicationVersion || Constants.expoConfig?.version || APP_VERSION;
      } catch (_) {
        // Keep the fallback for older binaries where the optional module is unavailable.
      }
      const response = await fetch(`${backendUrl}/api/mobile-version?current=${encodeURIComponent(currentVersion)}`, { cache: 'no-store' });
      if (!response.ok) return;
      const result = await response.json();
      if (result && result.updateAvailable) setUpdateInfo(result);
    } catch (_) {
      // An update check must never block login or location tracking.
    }
  }, []);

  const enableTracking = useCallback(async (userId, accessToken) => {
    const Location = getLocation();
    const { LOCATION_TASK_NAME, sendCurrentLocationPing } = getLocationTask();
    const alreadyRunning = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME).catch(() => false);
    if (trackingStartedFor.current === userId && alreadyRunning) {
      try {
        const result = await sendCurrentLocationPing(accessToken);
        if (result && result.inactive) {
          trackingStartedFor.current = '';
          await stopBackgroundTracking();
          setTracking(false);
          setPermissionIssue(null);
          setMessage('Hourly location tracking is active while you are checked in.');
          return;
        }
        setPermissionIssue(null);
        setMessage('Hourly location tracking is active; the latest location was sent to your employer.');
      } catch (error) {
        setMessage(error.message || 'Live location could not be saved for your employer.');
      }
      setTracking(true);
      return;
    }
    trackingStartedFor.current = userId;
    try {
      const result = await startBackgroundTracking(accessToken);
      if (result && result.inactive) {
        trackingStartedFor.current = '';
        setTracking(false);
        setPermissionIssue(null);
        setMessage('Hourly location tracking is active while you are checked in.');
        return;
      }
      setTracking(true);
      if (result && result.immediatePingError) {
        setMessage(result.immediatePingError.message || 'Live location could not be saved for your employer.');
      } else {
        setPermissionIssue(null);
        setMessage('Hourly location tracking is active; the latest location was sent to your employer.');
      }
    } catch (error) {
      trackingStartedFor.current = '';
      setMessage(error.message || 'Location permission could not be enabled.');
    }
  }, []);

  const restoreNativeServices = useCallback(async () => {
    try {
      if (CLOUDFLARE_MODE) {
        // The WebView sends the Cloudflare access token after restoring its
        // session. Native registration is completed from that bridge event.
        return;
      }
      const sessionResult = await supabase.auth.getSession();
      const session = sessionResult && sessionResult.data && sessionResult.data.session;
      if (!session || !session.access_token) return;
      nativeSessionRef.current = session;
      // Register push notifications in the background when a signed-in
      // employee opens the native app. Permission failures are intentionally
      // non-blocking; the More screen can request permission again later.
      try { await registerNativePush(session.access_token); } catch (_) { }
      // Location failures remain non-blocking while the signed-in WebView
      // restores its session; location is enabled only for an active session.
      setTracking(false);
    } catch (_) {
      // The WebView will send the session again after sign-in if native storage
      // has not finished restoring yet.
    }
  }, [enableTracking]);

  const retryNativeSetup = useCallback(async () => {
    const session = nativeSessionRef.current;
    if (!session) return;
    let notificationError = null;
    let locationError = null;
    try {
      await registerNativePush(session.access_token);
    } catch (error) {
      notificationError = error;
    }
    try {
      if (nativeLocationActiveRef.current) await enableTracking(session.user && session.user.id || 'signed-in-user', session.access_token);
      else { await stopBackgroundTracking(); setTracking(false); }
    } catch (error) {
      locationError = error;
    }
    if (locationError) {
      setPermissionIssue({ kind: 'location', code: locationError.code || 'location', text: locationError.message || 'Location permission could not be enabled.' });
      setMessage(locationError.message || 'Location permission could not be enabled.');
    } else if (notificationError) {
      setPermissionIssue({ kind: 'notifications', code: notificationError.code || 'notifications', text: notificationError.message || 'Notifications could not be enabled.' });
      setMessage(nativeLocationActiveRef.current ? 'Live location is active. Push notifications are temporarily unavailable.' : (notificationError.message || 'Push notifications are temporarily unavailable.'));
    } else {
      setPermissionIssue(null);
      setMessage(nativeLocationActiveRef.current ? 'Notifications and live location are active.' : 'Notifications are active. Live location starts after employee sign-in.');
    }
  }, [enableTracking]);

  const handleMessage = useCallback(async (event) => {
    let messageData;
    try { messageData = JSON.parse(event.nativeEvent.data); } catch (_) { return; }
    if (messageData.type === 'download-payslip') {
      try {
        const FileSystem = getFileSystem();
        const filename = String(messageData.filename || 'payslip.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
        const base64Encoding = (FileSystem.EncodingType && FileSystem.EncodingType.Base64) || 'base64';
        const payload = String(messageData.data || '');
        if (!payload) throw new Error('The payslip file was empty. Please try again.');

        // Save directly into the Android Downloads folder. This avoids the
        // private-cache share activity that caused force-closes on devices
        // without a compatible PDF viewer. Android asks the user to grant
        // Downloads access the first time, then the file is a normal PDF that
        // can be opened from Files/Downloads.
        const storage = FileSystem.StorageAccessFramework;
        if (Platform.OS === 'android' && storage) {
          const rootUri = storage.getUriForDirectoryInRoot('Download');
          const permission = await storage.requestDirectoryPermissionsAsync(rootUri);
          if (!permission || !permission.granted) throw new Error('Choose the Downloads folder to save the payslip.');
          let savedUri;
          try {
            savedUri = await storage.createFileAsync(permission.directoryUri, filename, 'application/pdf');
          } catch (_) {
            const suffix = `-${Date.now()}`;
            savedUri = await storage.createFileAsync(permission.directoryUri, filename.replace(/\.pdf$/i, `${suffix}.pdf`), 'application/pdf');
          }
          await FileSystem.writeAsStringAsync(savedUri, payload, { encoding: base64Encoding });
          setMessage('Payslip downloaded to the Downloads folder.');
          return;
        }

        const directory = FileSystem.documentDirectory || FileSystem.cacheDirectory;
        if (!directory) throw new Error('Device storage is unavailable.');
        const target = `${directory}${filename}`;
        await FileSystem.writeAsStringAsync(target, payload, { encoding: base64Encoding });
        setMessage('Payslip PDF saved on this device.');
      } catch (error) {
        setMessage(error.message || 'Payslip PDF could not be downloaded.');
      }
      return;
    }
    if (messageData.type === 'native-notification-request') {
      const session = nativeSessionRef.current;
      if (!session || !session.access_token) {
        // This message can arrive while the WebView is still at the login
        // screen. Do not show a phone-settings error before authentication.
        setPermissionIssue(null);
        return;
      }
      try {
        await registerNativePush(session.access_token);
        setPermissionIssue(null);
        setMessage('Notifications are active.');
      } catch (error) {
        if (isNotificationAuthError(error)) {
          nativeSessionRef.current = null;
          setPermissionIssue(null);
          setMessage('Sign in to your employee account to enable notifications.');
        } else {
          setPermissionIssue({ kind: 'notifications', code: error.code || 'notifications', text: error.message || 'Notifications could not be enabled.' });
          setMessage(error.message || 'Notifications could not be enabled.');
        }
      }
      return;
    }
    if (messageData.type === 'native-overlay-state') {
      overlayOpenRef.current = messageData.open ? String(messageData.overlay || '') : '';
      return;
    }
    if (messageData.type === 'native-location-state') {
      nativeLocationActiveRef.current = !!messageData.active;
      let session = nativeSessionRef.current;
      if (!session || !session.access_token) {
        const sessionResult = await supabase.auth.getSession();
        session = sessionResult && sessionResult.data && sessionResult.data.session;
        if (session) nativeSessionRef.current = session;
      }
      if (!session || !session.access_token) return;
      if (messageData.active) {
        await enableTracking(session.user && session.user.id || 'signed-in-user', session.access_token);
      } else {
        trackingStartedFor.current = '';
        await stopBackgroundTracking();
        setTracking(false);
        setMessage('Live location is off until the employee signs in.');
      }
      return;
    }
    if (messageData.type === 'supabase-signed-out') {
      nativeLocationActiveRef.current = false;
      trackingStartedFor.current = '';
      await stopBackgroundTracking();
      await supabase.auth.signOut();
      setTracking(false);
      setMessage('');
      return;
    }
    if (messageData.type === 'cloudflare-signed-out') {
      nativeLocationActiveRef.current = false;
      trackingStartedFor.current = '';
      await stopBackgroundTracking();
      try { await getLocationTask().setNativeAccessToken(null); } catch (_) { }
      nativeSessionRef.current = null;
      setTracking(false);
      setMessage('');
      return;
    }
    if (messageData.type === 'cloudflare-session' && messageData.session?.access_token) {
      // Ignore tokens emitted while the WebView is still at the login gate.
      // A saved token without a resolved employee must never trigger push
      // registration or a permission card.
      if (!messageData.user?.id) return;
      const nativeSession = { access_token: messageData.session.access_token, user: messageData.user || null };
      nativeSessionRef.current = nativeSession;
      let notificationError = null;
      let locationError = null;
      try {
        await getLocationTask().setNativeAccessToken(nativeSession.access_token);
      } catch (error) {
        locationError = error;
      }
      if (!locationError) {
        try {
          await registerNativePush(nativeSession.access_token);
        } catch (error) {
          notificationError = error;
        }
      }
      if (!locationError && nativeLocationActiveRef.current) {
        try {
          await enableTracking(nativeSession.user?.id || 'signed-in-user', nativeSession.access_token);
        } catch (error) {
          locationError = error;
        }
      }
      if (locationError) {
        setPermissionIssue({ kind: 'location', code: locationError.code || 'location', text: locationError.message || 'Native location services could not be enabled.' });
        setMessage(locationError.message || 'Native location services could not be enabled.');
      } else if (notificationError) {
        if (isNotificationAuthError(notificationError)) {
          nativeSessionRef.current = null;
          setPermissionIssue(null);
          setMessage('Sign in to your employee account to enable notifications.');
        } else {
          setPermissionIssue({ kind: 'notifications', code: notificationError.code || 'notifications', text: notificationError.message || 'Notifications could not be enabled.' });
          setMessage(nativeLocationActiveRef.current ? 'Live location is active. Push notifications are temporarily unavailable.' : (notificationError.message || 'Push notifications are temporarily unavailable.'));
        }
      } else {
        setPermissionIssue(null);
        setMessage(nativeLocationActiveRef.current ? 'Notifications and live location are active.' : 'Notifications are active. Live location starts after employee sign-in.');
      }
      return;
    }
    if (messageData.type !== 'supabase-session' || !messageData.session) return;
    const nativeSession = messageData.session;
    if (!nativeSession.access_token || !nativeSession.refresh_token) return;
    nativeSessionRef.current = messageData.session;
    const result = await supabase.auth.setSession({ access_token: nativeSession.access_token, refresh_token: nativeSession.refresh_token });
    if (result.error) { setMessage('Location service could not connect to this account.'); return; }
    if (nativeLocationActiveRef.current) await enableTracking(nativeSession.user && nativeSession.user.id || 'signed-in-user', nativeSession.access_token);
  }, [enableTracking]);

  useEffect(() => {
    checkForUpdate();
    // Notification permission is requested only after the WebView sends a
    // confirmed employee session. Asking on the login screen caused the app
    // to show an authentication error as if it were a phone permission issue.
    restoreNativeServices();
    stopBackgroundTracking().then(() => setTracking(false)).catch(() => setTracking(false));
    const { data: listener } = supabase.auth.onAuthStateChange((_event, next) => {
      if (!next) setTracking(false);
    });
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        checkForUpdate();
        restoreNativeServices();
        // Retry after Android resumes from a transient FCM/Expo failure.
        if (CLOUDFLARE_MODE && webViewRef.current) {
          webViewRef.current.injectJavaScript('window.HRMSSyncNativeSession && window.HRMSSyncNativeSession(); true;');
        }
      }
    });
    const backSubscription = BackHandler.addEventListener('hardwareBackPress', () => {
      // An outdated binary must not be able to dismiss the update gate and
      // continue using the employee app. The user can leave Android normally,
      // but returning to this app keeps the mandatory update prompt visible.
      if (updateInfo) return true;
      if (overlayOpenRef.current && webViewRef.current) {
        // Close the WebView overlay directly. history.back() alone is not
        // reliable with Android's predictive-back/edge-swipe dispatcher.
        webViewRef.current.injectJavaScript('window.closeEmployeeOverlayFromNative ? window.closeEmployeeOverlayFromNative() : window.history.back(); true;');
        return true;
      }
      return false;
    });
    return () => { if (webViewLoadingTimerRef.current) clearTimeout(webViewLoadingTimerRef.current); listener.subscription.unsubscribe(); appState.remove(); backSubscription.remove(); };
  }, [checkForUpdate, restoreNativeServices, updateInfo]);

  const openPhoneSettings = useCallback(() => { Linking.openSettings().catch(() => {}); }, []);
  const openGooglePlayServices = useCallback(() => {
    Linking.openURL('market://details?id=com.google.android.gms')
      .catch(() => Linking.openURL('https://play.google.com/store/apps/details?id=com.google.android.gms'))
      .catch(() => openPhoneSettings());
  }, [openPhoneSettings]);

  return <SafeAreaProvider>
    <StatusBar barStyle="light-content" backgroundColor="#032e42" translucent={false} />
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
    <WebView
      ref={webViewRef}
      source={{ uri: employeeAppUrl }}
      style={styles.webview}
      originWhitelist={['https://*', 'http://*']}
      javaScriptEnabled
      domStorageEnabled
      sharedCookiesEnabled
      thirdPartyCookiesEnabled
      setSupportMultipleWindows={false}
      onLoadStart={handleWebViewLoadStart}
      onLoadEnd={handleWebViewLoadEnd}
      onError={handleWebViewError}
      onMessage={handleMessage}
      onFileDownload={({ nativeEvent }) => {
        const downloadUrl = nativeEvent && nativeEvent.downloadUrl;
        // The payslip is delivered through the base64 bridge above. Do not try
        // to hand WebView blob/data URLs to Android's URL resolver.
        if (downloadUrl && !/^(blob:|data:)/i.test(downloadUrl)) Linking.openURL(downloadUrl).catch(() => {});
      }}
      allowsBackForwardNavigationGestures
      cacheEnabled
      mediaCapturePermissionGrantType="grantIfSameHostElsePrompt"
    />
    {loading && <View style={styles.loadingOverlay}><LoadingScreen /></View>}
    {updateInfo && <View style={styles.noticeOverlay}><View style={styles.noticeCard}><Text style={styles.noticeTitle}>Update required</Text><Text style={styles.noticeBody}>{updateInfo.message || `Install version ${updateInfo.latestVersion} to continue using My HR.`}</Text><View style={styles.noticeActions}><Text onPress={() => Linking.openURL(updateInfo.apkUrl || APK_URL)} style={styles.noticePrimary}>Update now</Text></View></View></View>}
    {permissionIssue && <View style={styles.noticeOverlay}><View style={styles.noticeCard}><Text style={styles.noticeTitle}>{permissionIssue.kind === 'notifications' ? (permissionIssue.code === 'notifications-service-unavailable' ? 'Google Play Services unavailable' : 'Notifications need permission') : 'Live location needs permission'}</Text><Text style={styles.noticeBody}>{permissionIssue.text}</Text><View style={styles.noticeActions}><Text onPress={permissionIssue.code === 'notifications-service-unavailable' ? openGooglePlayServices : openPhoneSettings} style={styles.noticePrimary}>{permissionIssue.code === 'notifications-service-unavailable' ? 'Update Google Play' : 'Open phone settings'}</Text><Text onPress={retryNativeSetup} style={styles.noticeSecondary}>Retry</Text></View></View></View>}
    
    </SafeAreaView>
  </SafeAreaProvider>;
}

function LoadingScreen() {
  return <View style={styles.loading}><View style={styles.loadingCard}><Image source={require('./assets/icon.png')} style={styles.logoImage} resizeMode="contain" /><Text style={styles.logoName}>My HR</Text><Text style={styles.logoByline}>Fruitmaster Agro Fresh Pvt. Ltd.</Text><Text style={styles.loadingLabel}>LOADING WORKSPACE</Text><ActivityIndicator size="small" color="#f28a00" /></View></View>;
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#eef7f2' },
  webview: { flex: 1, backgroundColor: '#eef7f2' },
  loadingOverlay: { ...StyleSheet.absoluteFillObject, zIndex: 30, backgroundColor: '#eef7f2' },
  noticeOverlay: { ...StyleSheet.absoluteFillObject, zIndex: 20, justifyContent: 'flex-end', padding: 16, backgroundColor: 'rgba(3,46,66,0.16)' },
  noticeCard: { backgroundColor: '#fff', borderRadius: 18, padding: 18, shadowColor: '#032e42', shadowOpacity: 0.18, shadowRadius: 12, elevation: 8 },
  noticeTitle: { color: '#032e42', fontSize: 18, fontWeight: '800', marginBottom: 8 },
  noticeBody: { color: '#52636b', fontSize: 14, lineHeight: 21 },
  noticeActions: { flexDirection: 'row', alignItems: 'center', marginTop: 16, gap: 18 },
  noticePrimary: { color: '#d66b00', fontWeight: '800', fontSize: 14 },
  noticeSecondary: { color: '#315b69', fontWeight: '700', fontSize: 14 },
  loading: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center', backgroundColor: '#eef7f2' },
  loadingCard: { width: 280, minHeight: 300, alignItems: 'center', justifyContent: 'center', paddingVertical: 28 },
  logoImage: { width: 168, height: 168, marginBottom: 12 },
  logoName: { color: '#032e42', fontSize: 28, fontWeight: '800', lineHeight: 32 },
  logoByline: { color: '#3b9154', fontSize: 14, fontWeight: '700', lineHeight: 20, textAlign: 'center', marginBottom: 18 },
  loadingLabel: { color: '#678274', fontSize: 11, letterSpacing: 2, marginBottom: 10 },
  trackingPill: { position: 'absolute', top: 32, right: 10, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 16, backgroundColor: 'rgba(7,53,73,0.88)' },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#45d483', marginRight: 6 },
  trackingText: { color: '#fff', fontSize: 11, fontWeight: '700' }
});

