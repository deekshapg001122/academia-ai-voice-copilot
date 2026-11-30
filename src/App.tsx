import { useEffect, useRef, useState, type FormEvent } from 'react'
import { APIRequestError, del, get, post } from './api'
import {
  createTranscriptAccumulator,
  runTranscription,
  type TranscriptAccumulatorState,
  type TranscriptionInput,
  type TranscriptionResult,
  type Transcriber,
} from './transcription'
import './App.css'

type Message = {
  id: string
  role: 'user' | 'assistant'
  content: string
}

type HealthStatus = {
  status: string
  llm_configured: boolean
  stt_configured: boolean
}

type ContextResponse = {
  context_id: string
  accepted: boolean
  image_included: boolean
}

type PlanResponse = {
  action_id: string
  action: string
  title: string
  content: string
  requires_approval: boolean
  approval_id?: string
}

type ApprovalResponse = {
  action_id: string
  status: string
  approval_id?: string
}

type Note = {
  note_id: string
  title: string
  content: string
}

type ChatResponse = {
  response: string
}

type SessionResponse = {
  session_id: string
  messages: Array<Pick<Message, 'role' | 'content'>>
  notes: Note[]
}

type BrowserSpeechRecognitionResult = {
  transcript: string
}

type BrowserSpeechRecognitionEvent = {
  results: ArrayLike<ArrayLike<BrowserSpeechRecognitionResult>>
}

type BrowserSpeechRecognitionErrorEvent = {
  error: string
}

interface BrowserSpeechRecognition {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null
  onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}

type BrowserSpeechRecognitionConstructor = new () => BrowserSpeechRecognition

function getBrowserSpeechRecognition(): BrowserSpeechRecognitionConstructor | undefined {
  const browserWindow = window as Window & {
    SpeechRecognition?: BrowserSpeechRecognitionConstructor
    webkitSpeechRecognition?: BrowserSpeechRecognitionConstructor
  }
  return browserWindow.SpeechRecognition ?? browserWindow.webkitSpeechRecognition
}

const apiTranscriber: Transcriber = {
  async transcribe({ audio, language, signal }: TranscriptionInput): Promise<TranscriptionResult> {
    const audioDataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => {
        if (typeof reader.result === 'string') resolve(reader.result)
        else reject(new Error('Could not read the voice recording.'))
      }
      reader.onerror = () => reject(new Error('Could not read the voice recording.'))
      reader.readAsDataURL(audio)
    })
    const result = await post<TranscriptionResult>('/api/v1/voice/transcribe', {
      audio_data_url: audioDataUrl,
      language,
    })
    if (signal?.aborted) {
      throw new DOMException('Transcription was cancelled.', 'AbortError')
    }
    return result
  },
}

const SESSION_STORAGE_KEY = 'aivc-session-id'

function App() {
  const [messages, setMessages] = useState<Message[]>([
    {
      id: crypto.randomUUID(),
      role: 'assistant',
      content: 'Hi, I’m your AI Voice Co-Pilot. Ask a question, or share a screen capture when you want me to use visual context.',
    },
  ])
  const [input, setInput] = useState('')
  const [screenImage, setScreenImage] = useState('')
  const [contextId, setContextId] = useState<string | null>(null)
  const [captureStatus, setCaptureStatus] = useState('No screen context shared')
  const [error, setError] = useState('')
  const [isSending, setIsSending] = useState(false)
  const [isSessionLoading, setIsSessionLoading] = useState(true)
  const [isCapturing, setIsCapturing] = useState(false)
  const [isListening, setIsListening] = useState(false)
  const [isStartingRecording, setIsStartingRecording] = useState(false)
  const [isTranscribing, setIsTranscribing] = useState(false)
  const [transcriptState, setTranscriptState] = useState<TranscriptAccumulatorState>({
    status: 'idle',
    segments: [],
  })
  const [allowBrowserDictation, setAllowBrowserDictation] = useState(false)
  const [isSpeaking, setIsSpeaking] = useState(false)
  const [health, setHealth] = useState<HealthStatus | null>(null)
  const [plan, setPlan] = useState<PlanResponse | null>(null)
  const [isPlanning, setIsPlanning] = useState(false)
  const [isApproving, setIsApproving] = useState(false)
  const [notes, setNotes] = useState<Note[]>([])
  const [sessionId] = useState(() => {
    const storedSessionId = window.sessionStorage.getItem(SESSION_STORAGE_KEY)
    if (storedSessionId) return storedSessionId
    const newSessionId = crypto.randomUUID()
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, newSessionId)
    return newSessionId
  })
  const [speakReplies, setSpeakReplies] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const speechRecognitionRef = useRef<BrowserSpeechRecognition | null>(null)
  const microphoneStreamRef = useRef<MediaStream | null>(null)
  const audioChunksRef = useRef<Blob[]>([])
  const activeUtteranceRef = useRef<SpeechSynthesisUtterance | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      const recorder = recorderRef.current
      if (recorder && recorder.state !== 'inactive') {
        recorder.onstop = null
        recorder.stop()
      }
      microphoneStreamRef.current?.getTracks().forEach((track) => track.stop())
      speechRecognitionRef.current?.abort()
      stopSpeaking()
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    get<HealthStatus>('/api/v1/health', { signal: controller.signal })
      .then(setHealth)
      .catch((healthError: unknown) => {
        if (!(healthError instanceof Error && healthError.name === 'AbortError')) {
          setHealth(null)
          setError(healthError instanceof Error ? healthError.message : 'The API health check failed.')
        }
      })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    get<SessionResponse>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
      { signal: controller.signal },
    )
      .then((session) => {
        setNotes(session.notes)
        if (session.messages.length) {
          setMessages([
            {
              id: crypto.randomUUID(),
              role: 'assistant',
              content: 'Welcome back. Your conversation is available until the API server restarts.',
            },
            ...session.messages.map((message) => ({
              ...message,
              id: crypto.randomUUID(),
            })),
          ])
        }
      })
      .catch((sessionError: unknown) => {
        if (!(sessionError instanceof Error && sessionError.name === 'AbortError')) {
          setError(sessionError instanceof Error ? sessionError.message : 'Could not load the demo session.')
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setIsSessionLoading(false)
      })
    return () => controller.abort()
  }, [sessionId])

  async function sendMessage(rawMessage: string) {
    const message = rawMessage.trim()
    if (!message || isSending || isSessionLoading) return
    if (isCapturing) {
      setError('Wait for the screen capture to finish before sending your message.')
      return
    }
    if (plan) {
      setError('Approve or decline the pending action before sending another message.')
      return
    }

    setError('')
    setPlan(null)
    setIsSending(true)
    setInput('')
    const userMessageId = crypto.randomUUID()
    setMessages((current) => [...current, { id: userMessageId, role: 'user', content: message }])

    try {
      let submittedContextId = contextId ?? undefined
      if (screenImage && !submittedContextId) {
        const context = await post<ContextResponse>('/api/v1/context', {
          session_id: sessionId,
          image_data_url: screenImage,
        })
        submittedContextId = context.context_id
        setContextId(context.context_id)
      }

      const result = await post<ChatResponse>('/api/v1/ai/chat', {
        session_id: sessionId,
        message,
        context_id: submittedContextId,
      })
      const answer = result.response
      const assistantMessage: Message = {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: answer,
      }
      setMessages((current) => [...current, assistantMessage])
      if (screenImage) {
        setScreenImage('')
        setContextId(null)
        setCaptureStatus('Screen snapshot sent for this message')
      }
      if (speakReplies && 'speechSynthesis' in window) {
        speakMessage(answer)
      }
    } catch (requestError) {
      setInput(message)
      setMessages((current) => current.filter((entry) => entry.id !== userMessageId))
      if (requestError instanceof APIRequestError && requestError.code === 'CONTEXT_NOT_FOUND') {
        setContextId(null)
      }
      setError(requestError instanceof Error ? requestError.message : 'The request failed unexpectedly.')
    } finally {
      setIsSending(false)
      inputRef.current?.focus()
    }
  }

  async function captureScreen() {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setError('Screen capture is not available in this browser. Use a current version of Chrome or Edge on localhost.')
      return
    }

    if (contextId) {
      try {
        await del<{ deleted: boolean }>(`/api/v1/context/${contextId}`)
      } catch (deleteError) {
        if (!(deleteError instanceof APIRequestError && deleteError.code === 'CONTEXT_NOT_FOUND')) {
          setError(deleteError instanceof Error ? deleteError.message : 'Could not clear the previous screen context.')
          return
        }
      }
      setContextId(null)
    }

    setError('')
    setIsCapturing(true)
    setCaptureStatus('Waiting for screen-share permission…')
    let stream: MediaStream | undefined

    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
      const video = document.createElement('video')
      video.srcObject = stream
      await new Promise<void>((resolve, reject) => {
        video.onloadedmetadata = () => resolve()
        video.onerror = () => reject(new Error('Could not read the selected screen.'))
      })
      await video.play()

      const canvas = document.createElement('canvas')
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      canvas.getContext('2d')?.drawImage(video, 0, 0)
      stream.getTracks().forEach((track) => track.stop())
      stream = undefined
      video.srcObject = null

      setCaptureStatus('Screen snapshot ready')
      const maxDimension = 1_600
      const scale = Math.min(1, maxDimension / Math.max(canvas.width, canvas.height))
      if (scale < 1) {
        const resized = document.createElement('canvas')
        resized.width = Math.round(canvas.width * scale)
        resized.height = Math.round(canvas.height * scale)
        resized.getContext('2d')?.drawImage(canvas, 0, 0, resized.width, resized.height)
        canvas.width = resized.width
        canvas.height = resized.height
        canvas.getContext('2d')?.drawImage(resized, 0, 0)
      }
      const imageData = canvas.toDataURL('image/jpeg', 0.72)
      if (imageData.length > 5_000_000) {
        throw new Error('That capture is too large to send. Select a single window or a smaller screen area.')
      }
      setScreenImage(imageData)
      setCaptureStatus('One screen snapshot is ready; it will be sent only with your next message')
    } catch (captureError) {
      setCaptureStatus('No screen context shared')
      setError(captureError instanceof Error ? captureError.message : 'Screen capture failed.')
    } finally {
      stream?.getTracks().forEach((track) => track.stop())
      setIsCapturing(false)
    }
  }

  async function clearScreenContext() {
    setError('')
    if (contextId) {
      try {
        await del<{ deleted: boolean }>(`/api/v1/context/${contextId}`)
      } catch (deleteError) {
        setError(deleteError instanceof Error ? deleteError.message : 'Could not clear screen context from the API.')
      }
    }
    setContextId(null)
    setScreenImage('')
    setCaptureStatus('No screen context shared')
  }

  async function clearConversation() {
    setError('')
    try {
      await del<{ cleared: boolean }>(
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/conversation`,
      )
      setMessages([
        {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: 'Conversation cleared. Ask a new question whenever you’re ready.',
        },
      ])
      setPlan(null)
      setScreenImage('')
      setContextId(null)
      setCaptureStatus('Conversation and screen context cleared')
    } catch (clearError) {
      setError(clearError instanceof Error ? clearError.message : 'Could not clear the conversation.')
    }
  }

  async function transcribeRecording(blob: Blob) {
    if (!blob.size) {
      setError('No audio was recorded. Try recording your request again.')
      return
    }
    if (blob.size > 10_000_000) {
      setError('The recording is larger than 10 MB. Try a shorter voice request.')
      return
    }

    setIsTranscribing(true)
    setError('')
    try {
      const accumulator = createTranscriptAccumulator()
      const result = await runTranscription(
        { audio: blob, language: 'en' },
        apiTranscriber,
        accumulator,
        (state) => {
          if (mountedRef.current) setTranscriptState(state)
        },
      )
      if (result.status !== 'completed') {
        throw new Error('Transcription did not complete successfully.')
      }
      if (mountedRef.current) {
        setInput(result.text)
        inputRef.current?.focus()
      }
    } catch (transcriptionError) {
      if (mountedRef.current) {
        setError(
          transcriptionError instanceof Error
            ? transcriptionError.message
            : 'Voice transcription failed.',
        )
      }
    } finally {
      if (mountedRef.current) setIsTranscribing(false)
    }
  }

  async function toggleVoiceInput() {
    if (isListening) {
      if (speechRecognitionRef.current) {
        speechRecognitionRef.current.stop()
        return
      }
      if (recorderRef.current?.state === 'recording') recorderRef.current.stop()
      microphoneStreamRef.current?.getTracks().forEach((track) => track.stop())
      return
    }

    if (isStartingRecording || isTranscribing || isSessionLoading || isSending || plan) return
    if (!health?.stt_configured) {
      const Recognition = getBrowserSpeechRecognition()
      if (!allowBrowserDictation || !Recognition) {
        setError(
          Recognition
            ? 'Enable browser dictation first. Your browser may send audio to its speech service.'
            : 'Voice transcription is unavailable with local Ollama in this browser. Type your message instead.',
        )
        return
      }
      setError('')
      setIsStartingRecording(true)
      try {
        const recognition = new Recognition()
        recognition.lang = 'en-US'
        recognition.continuous = false
        recognition.interimResults = false
        recognition.onresult = (event) => {
          const transcript = event.results[0]?.[0]?.transcript.trim()
          if (transcript && mountedRef.current) {
            setInput(transcript)
            inputRef.current?.focus()
          }
        }
        recognition.onerror = (event) => {
          if (mountedRef.current) {
            setError(
              event.error === 'not-allowed'
                ? 'Microphone permission was denied. Allow microphone access or type your message.'
                : `Browser dictation failed (${event.error}). You can type your message instead.`,
            )
          }
        }
        recognition.onend = () => {
          speechRecognitionRef.current = null
          if (mountedRef.current) setIsListening(false)
        }
        speechRecognitionRef.current = recognition
        recognition.start()
        setIsListening(true)
      } catch (recognitionError) {
        speechRecognitionRef.current = null
        setError(
          recognitionError instanceof Error
            ? `Could not start browser dictation: ${recognitionError.message}`
            : 'Could not start browser dictation.',
        )
      } finally {
        setIsStartingRecording(false)
      }
      return
    }

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('Microphone recording is not supported in this browser. You can still type a message.')
      return
    }

    setError('')
    setIsStartingRecording(true)
    let stream: MediaStream | undefined
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!mountedRef.current) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      const supportedMimeType = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/ogg;codecs=opus',
        'audio/mp4',
      ].find((mimeType) => MediaRecorder.isTypeSupported(mimeType))
      const recorder = supportedMimeType
        ? new MediaRecorder(stream, { mimeType: supportedMimeType })
        : new MediaRecorder(stream)
      microphoneStreamRef.current = stream
      audioChunksRef.current = []
      recorder.ondataavailable = (event) => {
        if (event.data.size) audioChunksRef.current.push(event.data)
      }
      recorder.onerror = () => {
        recorder.onstop = null
        audioChunksRef.current = []
        stream?.getTracks().forEach((track) => track.stop())
        microphoneStreamRef.current = null
        recorderRef.current = null
        if (mountedRef.current) {
          setError('Microphone recording failed. Check your browser permissions and try again.')
          setIsListening(false)
        }
      }
      recorder.onstop = () => {
        const audio = new Blob(audioChunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        })
        audioChunksRef.current = []
        stream?.getTracks().forEach((track) => track.stop())
        microphoneStreamRef.current = null
        recorderRef.current = null
        if (mountedRef.current) {
          setIsListening(false)
          void transcribeRecording(audio)
        }
      }
      recorderRef.current = recorder
      recorder.start()
      setIsListening(true)
    } catch (microphoneError) {
      stream?.getTracks().forEach((track) => track.stop())
      if (mountedRef.current) {
        setError(
          microphoneError instanceof Error
            ? `Could not access your microphone: ${microphoneError.message}`
            : 'Could not access your microphone.',
        )
        setIsListening(false)
      }
    } finally {
      if (mountedRef.current) setIsStartingRecording(false)
    }
  }

  async function prepareNote(message: Message) {
    setError('')
    setIsPlanning(true)
    try {
      const prepared = await post<PlanResponse>('/api/v1/agent/plan', {
        session_id: sessionId,
        title: 'Co-Pilot note',
        content: message.content.slice(0, 1_200),
      })
      setPlan(prepared)
    } catch (planError) {
      setError(planError instanceof Error ? planError.message : 'Could not prepare the note.')
    } finally {
      setIsPlanning(false)
    }
  }

  async function decidePlan(decision: 'approve' | 'reject') {
    if (!plan) return
    setError('')
    setIsApproving(true)
    try {
      let approvalId = plan.approval_id
      if (decision === 'approve' && !approvalId) {
        const result = await post<ApprovalResponse>('/api/v1/approvals', {
          action_id: plan.action_id,
          decision,
        })
        approvalId = result.approval_id
        if (approvalId) setPlan({ ...plan, approval_id: approvalId })
      }

      if (decision === 'approve') {
        if (!approvalId) {
          throw new Error('The approval service did not return an approval token.')
        }
        const note = await post<Note>('/api/v1/tools/execute', {
          action_id: plan.action_id,
          approval_id: approvalId,
        })
        setNotes((current) => [note, ...current])
        setCaptureStatus('Approved note saved in this demo session')
      } else {
        await post<ApprovalResponse>('/api/v1/approvals', {
          action_id: plan.action_id,
          decision: 'reject',
        })
        setCaptureStatus('Proposed action rejected')
      }
      setPlan(null)
    } catch (approvalError) {
      setError(approvalError instanceof Error ? approvalError.message : 'The approval request failed.')
    } finally {
      setIsApproving(false)
    }
  }

  function stopSpeaking() {
    if ('speechSynthesis' in window) window.speechSynthesis.cancel()
    activeUtteranceRef.current = null
    if (mountedRef.current) setIsSpeaking(false)
  }

  function speakMessage(content: string) {
    if (!('speechSynthesis' in window)) {
      setError('Voice playback is not supported in this browser.')
      return
    }
    window.speechSynthesis.cancel()
    const utterance = new SpeechSynthesisUtterance(content)
    const finishUtterance = () => {
      if (activeUtteranceRef.current === utterance) {
        activeUtteranceRef.current = null
        if (mountedRef.current) setIsSpeaking(false)
      }
    }
    utterance.onend = finishUtterance
    utterance.onerror = finishUtterance
    activeUtteranceRef.current = utterance
    setIsSpeaking(true)
    window.speechSynthesis.speak(utterance)
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (isListening || isStartingRecording || isTranscribing) {
      setError('Stop recording and wait for transcription before sending your message.')
      return
    }
    void sendMessage(input)
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="AI Voice Co-Pilot home">
          <span className="brand-mark" aria-hidden="true">✦</span>
          <span>Academia <strong>Co-Pilot</strong></span>
        </a>
        <div className="topbar-right">
          <label className="voice-toggle">
            <input
              type="checkbox"
              checked={speakReplies}
              onChange={(event) => {
                setSpeakReplies(event.target.checked)
                if (!event.target.checked) stopSpeaking()
              }}
            />
            Speak replies
          </label>
          {isSpeaking && (
            <button className="text-button" type="button" onClick={stopSpeaking}>
              Stop speaking
            </button>
          )}
          <span className={`service-status ${health?.llm_configured ? 'ready' : ''}`}>
            <span className="status-dot" />
            {health?.llm_configured ? 'AI configured' : 'AI setup needed'}
          </span>
        </div>
      </header>

      <div className="workspace">
        <section className="conversation-panel" aria-label="Conversation">
          <div className="conversation-heading">
            <div>
              <p className="eyebrow">YOUR WORKSPACE ASSISTANT</p>
              <h1>What can I help with?</h1>
              <p className="subheading">Ask about your work, or share a screen for context.</p>
            </div>
            <div className="heading-actions">
              <button
                className="clear-button"
                type="button"
                onClick={() => void clearConversation()}
                disabled={isSessionLoading || isSending || isListening || isTranscribing || isApproving || isPlanning}
              >
                Clear conversation
              </button>
              <span className="privacy-chip"><span className="lock-icon">●</span> You’re in control</span>
            </div>
          </div>

          <div className="message-list" aria-live="polite">
            {messages.map((message) => (
              <article className={`message ${message.role}`} key={message.id}>
                <div className="avatar" aria-hidden="true">{message.role === 'assistant' ? '✦' : 'Y'}</div>
                <div className="message-content">
                  <div className="message-meta">
                    <strong>{message.role === 'assistant' ? 'Co-Pilot' : 'You'}</strong>
                    {message.role === 'assistant' && (
                      <div className="message-actions">
                        <button className="text-button" type="button" onClick={() => speakMessage(message.content)}>
                          Listen
                        </button>
                        <button
                          className="text-button"
                          type="button"
                          onClick={() => void prepareNote(message)}
                          disabled={isPlanning || isSending || plan !== null}
                        >
                          Save as note
                        </button>
                      </div>
                    )}
                  </div>
                  <p>{message.content}</p>
                </div>
              </article>
            ))}
            {isSending && (
              <div className="thinking" role="status">
                <span className="thinking-dots"><i /><i /><i /></span>
                Thinking through your request…
              </div>
            )}
          </div>

          {error && (
            <div className="error-banner" role="alert">
              <span>{error}</span>
              <button type="button" onClick={() => setError('')} aria-label="Dismiss error">×</button>
            </div>
          )}

          <form className="composer" onSubmit={handleSubmit}>
            {screenImage && (
              <div className="context-tag">
                <span aria-hidden="true">▧</span>
                Screen snapshot attached
                <button
                  type="button"
                  aria-label="Remove screen context"
                  onClick={() => void clearScreenContext()}
                >
                  ×
                </button>
                <img className="screen-preview" src={screenImage} alt="Preview of the selected screen snapshot" />
              </div>
            )}
            <textarea
              ref={inputRef}
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  if (isListening || isStartingRecording || isTranscribing) {
                    setError('Stop recording and wait for transcription before sending your message.')
                  } else {
                    void sendMessage(input)
                  }
                }
              }}
              placeholder="Ask me anything about what you’re working on…"
              aria-label="Message to Co-Pilot"
              maxLength={4_000}
              rows={2}
            />
            <div className="composer-toolbar">
              <div className="composer-tools">
                <button
                  className={`tool-button ${isCapturing ? 'active' : ''}`}
                  type="button"
                  onClick={() => void captureScreen()}
                  disabled={isSessionLoading || isCapturing || isSending || isListening || isStartingRecording || isTranscribing || plan !== null}
                  aria-label="Capture one screen snapshot"
                >
                  <span aria-hidden="true">▧</span>
                  {isCapturing ? 'Capturing…' : 'Capture screen'}
                </button>
                <button
                  className={`tool-button ${isListening ? 'active listening' : ''}`}
                  type="button"
                  onClick={toggleVoiceInput}
                  disabled={isSessionLoading || isStartingRecording || isSending || isCapturing || isTranscribing || plan !== null}
                  aria-label={isListening ? 'Stop voice input' : 'Start voice input'}
                >
                  <span aria-hidden="true">{isListening ? '■' : '◉'}</span>
                  {isTranscribing ? 'Transcribing…' : isListening ? 'Stop listening' : 'Voice input'}
                </button>
              </div>
              <button className="send-button" type="submit" disabled={isSessionLoading || !input.trim() || isSending || isCapturing || isListening || isStartingRecording || isTranscribing || plan !== null}>
                Send <span aria-hidden="true">↗</span>
              </button>
            </div>
          </form>
          {transcriptState.status === 'collecting' && (
            <p className="composer-note" role="status">Assembling transcript…</p>
          )}
          {transcriptState.status === 'completed' && transcriptState.confidence !== null && (
            <p className="composer-note" role="status">
              Transcript confidence: {Math.round(transcriptState.confidence * 100)}%
            </p>
          )}
          {!health?.stt_configured && getBrowserSpeechRecognition() && (
            <label className="browser-dictation-toggle">
              <input
                type="checkbox"
                checked={allowBrowserDictation}
                onChange={(event) => setAllowBrowserDictation(event.target.checked)}
                disabled={isListening || isStartingRecording || isTranscribing}
              />
              Allow browser dictation (audio may be processed by your browser’s speech service)
            </label>
          )}
          <p className="composer-note">
            {captureStatus}. One selected frame is sent to your configured AI provider only when you send a message; it is not saved.
            {allowBrowserDictation && !health?.stt_configured && ' Dictation is handled by the browser and may use its online speech service.'}
          </p>
        </section>

        <aside className="context-panel" aria-label="Context and actions">
          <div className="side-card context-card">
            <div className="card-heading">
              <div className="card-icon">◉</div>
              <div>
                <h2>Context</h2>
                <p>Shared only when you choose</p>
              </div>
            </div>
            <div className="context-row">
              <span className="context-indicator" />
              <span>Screen capture</span>
              <strong>{screenImage ? 'Ready' : 'Off'}</strong>
            </div>
            <div className="context-row">
              <span className={`context-indicator voice-indicator ${isListening ? 'active' : ''}`} />
              <span>Microphone</span>
              <strong>{isListening ? 'Active' : 'Off'}</strong>
            </div>
            <div className="privacy-note">
              A single frame is captured only after you click Capture screen. It is not uploaded until you send a message and is not stored by this demo.
            </div>
          </div>

          {plan && (
            <div className="side-card approval-card">
              <div className="approval-heading">
                <span className="approval-icon">!</span>
                <div>
                  <p className="eyebrow">APPROVAL REQUIRED</p>
                  <h2>Save a note?</h2>
                </div>
              </div>
              <p className="approval-copy">This will save the response in this demo session. Nothing is written to your files.</p>
              <div className="note-preview">
                <strong>{plan.title}</strong>
                <p>{plan.content}</p>
              </div>
              <div className="approval-actions">
                <button type="button" className="quiet-button" onClick={() => void decidePlan('reject')} disabled={isApproving || Boolean(plan.approval_id)}>
                  Decline
                </button>
                <button type="button" className="approve-button" onClick={() => void decidePlan('approve')} disabled={isApproving}>
                  {isApproving ? 'Saving…' : 'Approve & save'}
                </button>
              </div>
            </div>
          )}

          <div className="side-card notes-card">
            <div className="card-heading">
              <div className="card-icon note-icon">▤</div>
              <div>
                <h2>Saved notes</h2>
                <p>Current demo session</p>
              </div>
            </div>
            {notes.length ? (
              <ul className="note-list">
                {notes.map((note) => <li key={note.note_id}>{note.title}</li>)}
              </ul>
            ) : (
              <p className="empty-notes">Approved notes will appear here.</p>
            )}
          </div>
        </aside>
      </div>
      <footer className="footer">
        <span>AI Voice Co-Pilot · MVP demo</span>
        <span>Mic and screen permissions are always user-initiated.</span>
      </footer>
    </main>
  )
}

export default App
