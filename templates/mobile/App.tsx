import { useState } from "react";
import { Button, Linking, StyleSheet, Text, View } from "react-native";
import { expo } from "./app.json";

export default function App() {
  const [error, setError] = useState(false);
  async function signIn() {
    setError(false);
    try {
      const url = new URL(expo.extra.signInUrl);
      if (url.protocol !== "https:" || url.username || url.password || url.hostname.endsWith(".example.com")) {
        throw new Error();
      }
      await Linking.openURL(url.href);
    } catch {
      setError(true);
    }
  }
  return (
    <View style={styles.page}>
      <Text accessibilityRole="header" style={styles.heading}>{expo.name}</Text>
      <Text>Open your client directory in the browser.</Text>
      <Button title="Sign in with Context" onPress={signIn} />
      {error && <Text accessibilityRole="alert">Check the sign-in address in app.json.</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, justifyContent: "center", padding: 32, gap: 20, backgroundColor: "white" },
  heading: { fontSize: 28, fontWeight: "600" },
});
