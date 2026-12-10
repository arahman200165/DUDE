const { AndroidConfig, withAndroidManifest } = require('expo/config-plugins');

/**
 * SaveSphere capture manifest policy (32-SS3, Milestone 903, PD-186). The capture COMPONENTS are declared by the local `dude-devtools-savesphere-capture` module's own manifest and merge in by themselves:
 * the exported share activity, the non-exported trampoline `SaveSphereLaunchActivity`, the NON-exported widget receiver and the Quick Settings tile (`BIND_QUICK_SETTINGS_TILE`). This plugin does not
 * redeclare them (two declarations would drift); it owns the parts a library manifest cannot:
 *
 *  - It strips `android.permission.FOREGROUND_SERVICE` and the `androidx.work.impl.foreground.SystemForegroundService` component that `androidx.work:work-runtime` (the one capture upload job in
 *    `dude-devtools-hub`) merges in. The job is a plain, network-constrained, never-expedited one-time job, so no foreground service may ever run; with the permission and the service both gone a mistaken
 *    `setForeground` or expedited request fails closed. `WAKE_LOCK` and `RECEIVE_BOOT_COMPLETED` (normal permissions the job needs) are accepted, see `with-android-privacy.cjs`.
 *  - It refuses a generated app manifest that exports anything but `MainActivity`, so a template change cannot widen the exported surface silently. The exported components of the MERGED release
 *    manifest are asserted exactly by `tests/mobile-native-privacy.test.mjs`.
 */
const FOREGROUND_SERVICE_PERMISSION = 'android.permission.FOREGROUND_SERVICE';
const WORK_FOREGROUND_SERVICE = 'androidx.work.impl.foreground.SystemForegroundService';
/** The only component the generated app manifest may export (the module and library manifests are checked on the merged manifest). */
const APP_EXPORTED_COMPONENTS = ['.MainActivity'];
const COMPONENT_KINDS = ['activity', 'activity-alias', 'service', 'receiver', 'provider'];

const isRemoved = item => item.$?.['tools:node'] === 'remove';

function assertExportedSurface(application) {
  for (const kind of COMPONENT_KINDS) {
    for (const item of application[kind] ?? []) {
      if (isRemoved(item) || item.$?.['android:exported'] !== 'true') continue;
      const name = item.$?.['android:name'];
      if (!APP_EXPORTED_COMPONENTS.includes(name)) throw new Error(`with-savesphere-capture: the generated app manifest exports ${kind} ${name}; only ${APP_EXPORTED_COMPONENTS.join(', ')} may be exported.`);
    }
  }
}

function applySaveSphereCapture(manifest) {
  const application = (manifest.manifest.application ?? [])[0];
  if (!application) throw new Error('with-savesphere-capture: <application> was not found in the generated manifest.');
  AndroidConfig.Manifest.ensureToolsAvailable(manifest);
  const permissions = manifest.manifest['uses-permission'] ?? [];
  manifest.manifest['uses-permission'] = [
    ...permissions.filter(item => item.$?.['android:name'] !== FOREGROUND_SERVICE_PERMISSION),
    { $: { 'android:name': FOREGROUND_SERVICE_PERMISSION, 'tools:node': 'remove' } },
  ];
  application.service = [
    ...(application.service ?? []).filter(item => item.$?.['android:name'] !== WORK_FOREGROUND_SERVICE),
    { $: { 'android:name': WORK_FOREGROUND_SERVICE, 'tools:node': 'remove' } },
  ];
  assertExportedSurface(application);
  return manifest;
}

module.exports = function withSaveSphereCapture(config) {
  return withAndroidManifest(config, mod => { applySaveSphereCapture(mod.modResults); return mod; });
};
module.exports.applySaveSphereCapture = applySaveSphereCapture;
module.exports.FOREGROUND_SERVICE_PERMISSION = FOREGROUND_SERVICE_PERMISSION;
module.exports.WORK_FOREGROUND_SERVICE = WORK_FOREGROUND_SERVICE;
module.exports.APP_EXPORTED_COMPONENTS = APP_EXPORTED_COMPONENTS;
