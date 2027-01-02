export type VoiceTurnOperations = {
  active: () => boolean;
  visible: () => boolean;
  listen: () => Promise<string>;
  submit: (text: string) => Promise<string | undefined>;
  speak: (text: string) => Promise<boolean | { transcript: string }>;
  wait: () => Promise<void>;
};

/** Run one microphone/model/speaker turn at a time, until stopped or interrupted. */
export async function runVoiceTurns(ops: VoiceTurnOperations): Promise<void> {
  let interruptedTranscript: string | undefined;
  while (ops.active()) {
    if (!ops.visible()) throw new Error('Voice conversation stopped while the app was in the background.');
    const transcript = (interruptedTranscript ?? await ops.listen()).trim();
    interruptedTranscript = undefined;
    if (!ops.active()) return;
    if (!ops.visible()) throw new Error('Voice conversation stopped while the app was in the background.');
    if (!transcript) {
      await ops.wait();
      continue;
    }
    if (transcript.length > 5000) throw new Error('The spoken message is too long. Please try a shorter message.');
    let reply: string | undefined;
    try {
      reply = await ops.submit(transcript);
    } catch (error) {
      if (!ops.active()) return;
      reply = /[\u0900-\u097f]/.test(transcript)
        ? 'माफ़ कीजिए, उस अनुरोध में गलती हुई। आप फिर से बोल सकते हैं।'
        : 'Sorry, that request failed. You can speak again.';
    }
    if (!ops.active()) return;
    if (!ops.visible()) throw new Error('Voice conversation stopped while the app was in the background.');
    const spokenReply = reply || (/[\u0900-\u097f]/.test(transcript)
      ? 'माफ़ कीजिए, मैं वह अनुरोध पूरा नहीं कर पाया। आप फिर से बोल सकते हैं।'
      : "I couldn't complete that request. You can try again.");
    const completed = await ops.speak(spokenReply);
    if (!ops.active()) return;
    if (!ops.visible() || completed === false) throw new Error('Voice conversation stopped.');
    if (typeof completed === 'object') {
      interruptedTranscript = completed.transcript;
      continue;
    }
    await ops.wait();
  }
}
