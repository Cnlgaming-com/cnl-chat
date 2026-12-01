'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export type VoiceRecorderError = 'voiceUnsupported' | 'voiceDenied';

export interface VoiceRecording {
    blob: Blob;
    durationSec: number;
}

const MAX_RECORDING_SEC = 300;

export function useVoiceRecorder() {
    const [isRecording, setIsRecording] = useState(false);
    const [elapsedSec, setElapsedSec] = useState(0);
    const recorderRef = useRef<MediaRecorder | null>(null);
    const streamRef = useRef<MediaStream | null>(null);
    const chunksRef = useRef<Blob[]>([]);
    const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const startedAtRef = useRef(0);

    const release = useCallback(() => {
        if (timerRef.current) {
            clearInterval(timerRef.current);
            timerRef.current = null;
        }
        // Stopping the tracks is what turns the browser's "recording" indicator off.
        streamRef.current?.getTracks().forEach(track => track.stop());
        streamRef.current = null;
        recorderRef.current = null;
        setIsRecording(false);
        setElapsedSec(0);
    }, []);

    const stop = useCallback((): Promise<VoiceRecording | null> => new Promise((resolve) => {
        const recorder = recorderRef.current;

        if (!recorder || recorder.state === 'inactive') {
            resolve(null);

            return;
        }

        const durationSec = (Date.now() - startedAtRef.current) / 1000;

        recorder.onstop = () => {
            const blob = new Blob(chunksRef.current, { type: recorder.mimeType });

            release();
            resolve({ blob, durationSec });
        };
        recorder.stop();
    }), [release]);

    const start = useCallback(async (): Promise<VoiceRecorderError | undefined> => {
        if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
            return 'voiceUnsupported';
        }

        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            const recorder = new MediaRecorder(stream);

            streamRef.current = stream;
            recorderRef.current = recorder;
            chunksRef.current = [];
            startedAtRef.current = Date.now();
            recorder.ondataavailable = (event) => {
                if (event.data.size > 0) {
                    chunksRef.current.push(event.data);
                }
            };
            recorder.start();
            setIsRecording(true);
            setElapsedSec(0);
            timerRef.current = setInterval(() => {
                setElapsedSec(Math.floor((Date.now() - startedAtRef.current) / 1000));
            }, 500);

            return undefined;
        }
        catch {
            release();

            return 'voiceDenied';
        }
    }, [release]);

    const cancel = useCallback(() => {
        const recorder = recorderRef.current;

        if (recorder && recorder.state !== 'inactive') {
            recorder.onstop = null;
            recorder.stop();
        }
        release();
    }, [release]);

    // Closing the panel mid-recording must not leave the microphone on.
    useEffect(() => cancel, [cancel]);

    return { isRecording, elapsedSec, isAtLimit: elapsedSec >= MAX_RECORDING_SEC, start, stop, cancel };
}
