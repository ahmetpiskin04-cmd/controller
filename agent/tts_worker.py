"""Konuşma üretim işçisi: ajan (agent.js) bunu kalıcı bir alt süreç olarak çalıştırır.

Girdi (stdin, satır başına bir JSON):   {"id": 1, "engine": "edge" | "piper", "text": "...", "voice": "tr-TR-AhmetNeural"}
Çıktı (stdout, satır başına bir JSON):  {"id": 1, "ok": true, "rate": 24000, "wav": "<base64 WAV, 16 bit mono>"}  ya da  {"id": 1, "ok": false, "error": "..."}

- edge:  Microsoft Edge'in sinir ağı sesleri (edge-tts, ücretsiz, resmî olmayan servis). MP3 gelir, miniaudio ile PCM'e çevrilir.
- piper: tamamen yerel Piper modeli (argv[1] = .onnx yolu). Model ilk istekte yüklenir ve bellekte tutulur.
Yalnızca bu betiğin ayrıldığı yalıtılmış ortamda (~/.evim/piper/venv) çalışır; kütüphaneler orada kuruludur.
"""
import asyncio
import base64
import io
import json
import sys
import wave

sys.stdin.reconfigure(encoding="utf-8")
sys.stdout.reconfigure(encoding="utf-8", newline="\n")

PIPER_MODEL = sys.argv[1] if len(sys.argv) > 1 else ""
_piper = None


def to_wav(pcm: bytes, rate: int) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return buf.getvalue()


async def edge_wav(text: str, voice: str) -> bytes:
    import edge_tts
    import miniaudio

    mp3 = bytearray()
    async for chunk in edge_tts.Communicate(text, voice).stream():
        if chunk["type"] == "audio":
            mp3 += chunk["data"]
    if len(mp3) < 1000:
        raise RuntimeError("Edge ses vermedi")
    dec = miniaudio.decode(bytes(mp3), output_format=miniaudio.SampleFormat.SIGNED16, nchannels=1, sample_rate=24000)
    return to_wav(dec.samples.tobytes(), 24000)


def piper_wav(text: str) -> bytes:
    global _piper
    from piper import PiperVoice

    if _piper is None:
        _piper = PiperVoice.load(PIPER_MODEL)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        _piper.synthesize_wav(text, w)
    return buf.getvalue()


def handle(req: dict) -> dict:
    rid = req.get("id")
    try:
        text = str(req.get("text", "")).strip()
        if not text or len(text) > 400:
            return {"id": rid, "ok": False, "error": "metin geçersiz"}
        if req.get("engine") == "edge":
            wav = asyncio.run(edge_wav(text, str(req.get("voice") or "tr-TR-AhmetNeural")))
        elif req.get("engine") == "piper":
            wav = piper_wav(text)
        else:
            return {"id": rid, "ok": False, "error": "bilinmeyen motor"}
        with wave.open(io.BytesIO(wav), "rb") as r:
            rate = r.getframerate()
        return {"id": rid, "ok": True, "rate": rate, "wav": base64.b64encode(wav).decode("ascii")}
    except Exception as e:  # tek istek hatası işçiyi düşürmesin
        return {"id": rid, "ok": False, "error": f"{type(e).__name__}: {e}"[:200]}


for line in sys.stdin:
    line = line.lstrip("﻿").strip()
    if not line:
        continue
    try:
        req = json.loads(line)
    except Exception:
        continue
    sys.stdout.write(json.dumps(handle(req), ensure_ascii=True) + "\n")
    sys.stdout.flush()
