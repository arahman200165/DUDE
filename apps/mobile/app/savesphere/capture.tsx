import { SaveSphereCaptureScreen } from '../../src/screens/savesphere-capture-screen';

/** A STATIC route: expo-router sorts it before the dynamic `[id]` sibling, so `/savesphere/capture` never opens an item (`capture-route.spec.ts`). */
export default function SaveSphereCaptureRoute() { return <SaveSphereCaptureScreen />; }
