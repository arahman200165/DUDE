import { useLocalSearchParams } from 'expo-router';
import { SaveSpherePdfScreen } from '../../src/screens/savesphere-pdf-screen';

export default function SaveSpherePdfRoute() {
  const { item, attachment } = useLocalSearchParams<{ item: string; attachment: string }>();
  return <SaveSpherePdfScreen itemId={typeof item === 'string' ? item : ''} attachmentId={typeof attachment === 'string' ? attachment : ''} />;
}
