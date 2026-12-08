/**
 * Height of the on-screen keyboard, 0 while it is hidden.
 *
 * KeyboardAvoidingView does not lift content under Android 15+ edge-to-edge
 * before React Native 0.86 (we are on 0.83), and a Modal's window never
 * resizes for the IME, so bottom sheets with a TextInput pad themselves by
 * this height instead.
 */
import { useEffect, useState } from 'react';
import { Keyboard } from 'react-native';

export function useKeyboardHeight(): number {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', (e) => setHeight(e.endCoordinates.height));
    const hide = Keyboard.addListener('keyboardDidHide', () => setHeight(0));
    return (): void => {
      show.remove();
      hide.remove();
    };
  }, []);
  return height;
}
