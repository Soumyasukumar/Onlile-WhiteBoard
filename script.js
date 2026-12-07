(() => {
    const APP_PREFIX = "chalktalk-room-";
    const ROOM_CODE_LENGTH = 6;
    const JOIN_TIMEOUT_MS = 10000;
    const BATCH_MAX_POINTS = 8;
    const BATCH_FLUSH_MS = 40;
    const DRAWING_INDICATOR_TIMEOUT_MS = 2500;
    const GUIDE_STORAGE_KEY = "chalktalk-guide-seen";

    // DOM Elements
    const canvas = document.getElementById("boardCanvas");
    const ctx = canvas.getContext("2d");
    const createRoomBtn = document.getElementById("createRoomBtn");
    const joinRoomBtn = document.getElementById("joinRoomBtn");
    const roomCodeInput = document.getElementById("roomCodeInput");
    const inviteGroup = document.getElementById("inviteGroup");
    const roomBadge = document.getElementById("roomBadge");
    const copyLinkBtn = document.getElementById("copyLinkBtn");
    const leaveRoomBtn = document.getElementById("leaveRoomBtn");
    const statusDot = document.getElementById("statusDot");
    const statusText = document.getElementById("statusText");
    const retryBtn = document.getElementById("retryBtn");
    const helpBtn = document.getElementById("helpBtn");
    const welcomeModal = document.getElementById("welcomeModal");
    const closeGuideBtn = document.getElementById("closeGuideBtn");
    const startDrawingBtn = document.getElementById("startDrawingBtn");
    const errorBanner = document.getElementById("errorBanner");
    const errorText = document.getElementById("errorText");
    const errorCloseBtn = document.getElementById("errorCloseBtn");
    const drawingIndicator = document.getElementById("drawingIndicator");
    const drawingIndicatorText = document.getElementById("drawingIndicatorText");
    const penBtn = document.getElementById("penBtn");
    const eraserBtn = document.getElementById("eraserBtn");
    const colorBtns = document.querySelectorAll(".color-btn");
    const brushSizeInput = document.getElementById("brushSize");
    const brushSizeVal = document.getElementById("brushSizeVal");
    const undoBtn = document.getElementById("undoBtn");
    const clearBtn = document.getElementById("clearBtn");
    const saveBtn = document.getElementById("saveBtn");
    const usernameInput = document.getElementById("usernameInput");
    const chatMessages = document.getElementById("chatMessages");
    const chatForm = document.getElementById("chatForm");
    const chatInput = document.getElementById("chatInput");

    // Canvas & Tool State
    let cssWidth = 1;
    let cssHeight = 1;
    let currentTool = "pen"; // "pen" | "eraser"
    let currentColor = "#f4f4ef";
    let currentSize = Number(brushSizeInput.value);

    // Stroke History (coordinates & brush size stored relative to canvas dimensions)
    let strokes = [];
    let localStrokeIds = [];
    let activePointerId = null;
    let activeStroke = null;

    // Live Point Batching State
    let pendingPoints = [];
    let batchTimer = null;

    // Remote "Friend is drawing" State
    let drawingHideTimer = null;

    // Networking State (PeerJS WebRTC Star Topology)
    let peer = null;
    let isHost = false;
    let hostConn = null;
    const guestConns = [];
    let currentRoomCode = "";
    let lastAction = null;
    let joinTimer = null;

    // Default Display Name
    usernameInput.value = `Chalker-${Math.floor(100 + Math.random() * 900)}`;

    function getUsername() {
        return usernameInput.value.trim() || "Friend";
    }

    function makeStrokeId() {
        return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    }

    function updateUndoButton() {
        undoBtn.disabled = localStrokeIds.length === 0;
    }

    function getBaseDimension() {
        return Math.max(1, Math.min(cssWidth, cssHeight));
    }

    // ---------- Welcome Guide Modal ----------
    function openGuide() {
        welcomeModal.classList.add("open");
    }

    function closeGuide() {
        welcomeModal.classList.remove("open");
        try {
            localStorage.setItem(GUIDE_STORAGE_KEY, "1");
        } catch {
            // Ignore storage errors in restricted contexts
        }
    }

    helpBtn.addEventListener("click", openGuide);
    closeGuideBtn.addEventListener("click", closeGuide);
    startDrawingBtn.addEventListener("click", closeGuide);

    welcomeModal.addEventListener("click", (e) => {
        if (e.target === welcomeModal) closeGuide();
    });

    window.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && welcomeModal.classList.contains("open")) {
            closeGuide();
        }
    });

    // Show welcome guide automatically on first visit (unless joining directly via link)
    const initialRoomParam = new URLSearchParams(window.location.search).get("room");
    try {
        if (!initialRoomParam && !localStorage.getItem(GUIDE_STORAGE_KEY)) {
            openGuide();
        }
    } catch {
        if (!initialRoomParam) openGuide();
    }

    // ---------- High-DPI Canvas Setup & Redraw ----------
    function resizeCanvas() {
        const rect = canvas.parentElement.getBoundingClientRect();
        const dpr = Math.min(window.devicePixelRatio || 1, 3);

        cssWidth = Math.max(1, rect.width);
        cssHeight = Math.max(1, rect.height);

        canvas.width = Math.round(cssWidth * dpr);
        canvas.height = Math.round(cssHeight * dpr);

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        redrawAll();
    }

    function applyStrokeStyle(stroke) {
        const pixelSize = Math.max(1, stroke.sizeRatio * getBaseDimension());
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.lineWidth = stroke.tool === "eraser" ? pixelSize * 2.4 : pixelSize;

        if (stroke.tool === "eraser") {
            ctx.globalCompositeOperation = "destination-out";
            ctx.strokeStyle = "rgba(0,0,0,1)";
            ctx.fillStyle = "rgba(0,0,0,1)";
            ctx.shadowBlur = 0;
        } else {
            ctx.globalCompositeOperation = "source-over";
            ctx.strokeStyle = stroke.color;
            ctx.fillStyle = stroke.color;
            ctx.shadowColor = stroke.color;
            ctx.shadowBlur = 1.2;
        }
    }

    function drawDot(point, stroke) {
        ctx.save();
        applyStrokeStyle(stroke);
        ctx.beginPath();
        ctx.arc(point.x * cssWidth, point.y * cssHeight, ctx.lineWidth / 2, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
    }

    function drawPointsChain(startPoint, points, stroke) {
        if (!startPoint || points.length === 0) return;
        ctx.save();
        applyStrokeStyle(stroke);
        ctx.beginPath();
        ctx.moveTo(startPoint.x * cssWidth, startPoint.y * cssHeight);
        for (const pt of points) {
            ctx.lineTo(pt.x * cssWidth, pt.y * cssHeight);
        }
        ctx.stroke();
        ctx.restore();
    }

    function drawStroke(stroke) {
        if (!stroke.points || stroke.points.length === 0) return;
        if (stroke.points.length === 1) {
            drawDot(stroke.points[0], stroke);
            return;
        }
        drawPointsChain(stroke.points[0], stroke.points.slice(1), stroke);
    }

    function redrawAll() {
        ctx.clearRect(0, 0, cssWidth, cssHeight);
        for (const stroke of strokes) {
            drawStroke(stroke);
        }
    }

    window.addEventListener("resize", resizeCanvas);
    resizeCanvas();

    // ---------- Live Stroke Batching ----------
    function flushPointBatch() {
        if (batchTimer) {
            clearTimeout(batchTimer);
            batchTimer = null;
        }
        if (!activeStroke || pendingPoints.length === 0) return;

        broadcast({
            type: "stroke-batch",
            id: activeStroke.id,
            points: pendingPoints,
        });
        pendingPoints = [];
    }

    function queuePointForBatch(point) {
        pendingPoints.push(point);
        if (pendingPoints.length >= BATCH_MAX_POINTS) {
            flushPointBatch();
        } else if (!batchTimer) {
            batchTimer = setTimeout(flushPointBatch, BATCH_FLUSH_MS);
        }
    }

    // ---------- Pointer Events (Mouse, Touch & Pen) ----------
    function getNormalizedPoint(e) {
        const rect = canvas.getBoundingClientRect();
        return {
            x: Number(((e.clientX - rect.left) / rect.width).toFixed(4)),
            y: Number(((e.clientY - rect.top) / rect.height).toFixed(4)),
        };
    }

    canvas.addEventListener("pointerdown", (e) => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        if (activePointerId !== null) return;

        activePointerId = e.pointerId;
        canvas.setPointerCapture(e.pointerId);

        const startPoint = getNormalizedPoint(e);
        activeStroke = {
            id: makeStrokeId(),
            tool: currentTool,
            color: currentColor,
            sizeRatio: Number((currentSize / getBaseDimension()).toFixed(5)),
            points: [startPoint],
        };

        strokes.push(activeStroke);
        localStrokeIds.push(activeStroke.id);
        updateUndoButton();

        drawDot(startPoint, activeStroke);
        broadcast({ type: "stroke-start", stroke: activeStroke });
        broadcast({ type: "drawing-state", isDrawing: true, sender: getUsername() });
    });

    canvas.addEventListener("pointermove", (e) => {
        if (e.pointerId !== activePointerId || !activeStroke) return;

        const nextPoint = getNormalizedPoint(e);
        const prevPoint = activeStroke.points[activeStroke.points.length - 1];

        activeStroke.points.push(nextPoint);
        drawPointsChain(prevPoint, [nextPoint], activeStroke);
        queuePointForBatch(nextPoint);
    });

    function endStroke(e) {
        if (e.pointerId !== activePointerId) return;
        flushPointBatch();
        broadcast({ type: "drawing-state", isDrawing: false, sender: getUsername() });
        activePointerId = null;
        activeStroke = null;
    }

    canvas.addEventListener("pointerup", endStroke);
    canvas.addEventListener("pointercancel", endStroke);

    // ---------- Friend Is Drawing Indicator ----------
    function showFriendDrawing(sender) {
        const name = sender || "Friend";
        drawingIndicatorText.textContent = `${name} is drawing...`;
        drawingIndicator.classList.add("visible");

        if (drawingHideTimer) clearTimeout(drawingHideTimer);
        drawingHideTimer = setTimeout(hideFriendDrawing, DRAWING_INDICATOR_TIMEOUT_MS);
    }

    function hideFriendDrawing() {
        if (drawingHideTimer) {
            clearTimeout(drawingHideTimer);
            drawingHideTimer = null;
        }
        drawingIndicator.classList.remove("visible");
    }

    // ---------- Toolbar Controls ----------
    function setTool(tool) {
        currentTool = tool;
        penBtn.classList.toggle("active", tool === "pen");
        eraserBtn.classList.toggle("active", tool === "eraser");
    }

    penBtn.addEventListener("click", () => setTool("pen"));
    eraserBtn.addEventListener("click", () => setTool("eraser"));

    colorBtns.forEach((btn) => {
        btn.addEventListener("click", () => {
            colorBtns.forEach((b) => b.classList.remove("active"));
            btn.classList.add("active");
            currentColor = btn.dataset.color;
            setTool("pen");
        });
    });

    brushSizeInput.addEventListener("input", () => {
        currentSize = Number(brushSizeInput.value);
        brushSizeVal.textContent = currentSize;
    });

    function undoLastStroke() {
        if (localStrokeIds.length === 0) return;
        flushPointBatch();
        const targetId = localStrokeIds.pop();
        strokes = strokes.filter((s) => s.id !== targetId);
        updateUndoButton();
        redrawAll();
        broadcast({ type: "undo", id: targetId });
    }

    undoBtn.addEventListener("click", undoLastStroke);

    window.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && document.activeElement.tagName !== "INPUT") {
            e.preventDefault();
            undoLastStroke();
        }
    });

    clearBtn.addEventListener("click", () => {
        flushPointBatch();
        strokes = [];
        localStrokeIds = [];
        updateUndoButton();
        redrawAll();
        broadcast({ type: "clear" });
    });

    // Download PNG at full high-DPI resolution
    saveBtn.addEventListener("click", () => {
        const exportCanvas = document.createElement("canvas");
        exportCanvas.width = canvas.width;
        exportCanvas.height = canvas.height;
        const eCtx = exportCanvas.getContext("2d");

        eCtx.fillStyle = "#1b3a2d";
        eCtx.fillRect(0, 0, exportCanvas.width, exportCanvas.height);
        eCtx.drawImage(canvas, 0, 0);

        const link = document.createElement("a");
        link.download = `chalk-talk-${currentRoomCode || "board"}.png`;
        link.href = exportCanvas.toDataURL("image/png");
        link.click();

        const originalText = saveBtn.textContent;
        saveBtn.textContent = "Downloaded!";
        setTimeout(() => (saveBtn.textContent = originalText), 1400);
    });

    // ---------- Plain-Text Chat with Timestamps ----------
    function formatTime(timestamp) {
        const date = timestamp ? new Date(timestamp) : new Date();
        return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    }

    function appendMessage(text, sender = null, isSelf = false, timestamp = Date.now()) {
        const div = document.createElement("div");

        if (!sender) {
            div.className = "msg system";
            div.textContent = text;
        } else {
            div.className = `msg${isSelf ? " self" : ""}`;

            const meta = document.createElement("div");
            meta.className = "msg-meta";
            meta.textContent = `${sender} · ${formatTime(timestamp)}`;

            const body = document.createElement("div");
            body.textContent = String(text);

            div.appendChild(meta);
            div.appendChild(body);
        }

        chatMessages.appendChild(div);
        chatMessages.scrollTop = chatMessages.scrollHeight;
    }

    chatForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const text = chatInput.value.trim();
        if (!text) return;

        const sender = getUsername();
        const timestamp = Date.now();
        appendMessage(text, sender, true, timestamp);
        broadcast({ type: "chat", sender, text, timestamp });
        chatInput.value = "";
    });

    // ---------- Status, Errors & Invite Links ----------
    function setStatus(label, state = "") {
        statusText.textContent = label;
        statusDot.className = "status-dot" + (state ? ` ${state}` : "");
    }

    function showError(message, showRetry = true) {
        errorText.textContent = message;
        errorBanner.classList.remove("hidden");
        retryBtn.classList.toggle("hidden", !showRetry);
    }

    function clearError() {
        errorBanner.classList.add("hidden");
        retryBtn.classList.add("hidden");
    }

    errorCloseBtn.addEventListener("click", clearError);

    function buildInviteLink(code) {
        const url = new URL(window.location.href);
        url.searchParams.set("room", code);
        return url.toString();
    }

    function showRoomInvite(code) {
        currentRoomCode = code;
        roomBadge.textContent = `Code: ${code}`;
        inviteGroup.classList.remove("hidden");
        try {
            window.history.replaceState({}, "", buildInviteLink(code));
        } catch {
            // Ignore on restricted file:// origins
        }
    }

    function copyWithFeedback(text, btn, defaultLabel, copiedLabel) {
        if (!navigator.clipboard) return;
        navigator.clipboard.writeText(text).then(() => {
            btn.textContent = copiedLabel;
            setTimeout(() => (btn.textContent = defaultLabel), 1500);
        });
    }

    roomBadge.addEventListener("click", () => {
        if (!currentRoomCode) return;
        copyWithFeedback(currentRoomCode, roomBadge, `Code: ${currentRoomCode}`, "Copied!");
    });

    copyLinkBtn.addEventListener("click", () => {
        if (!currentRoomCode) return;
        copyWithFeedback(buildInviteLink(currentRoomCode), copyLinkBtn, "Copy Link", "Link Copied!");
    });

    function friendlyErrorMessage(err, code) {
        switch (err?.type) {
            case "peer-unavailable":
                return `We couldn't find room "${code}". Double-check the 6-character code or ask your friend to create a new room.`;
            case "unavailable-id":
                return "That room code is already in use. Click Retry to generate a fresh room.";
            case "network":
            case "server-error":
            case "socket-error":
            case "socket-closed":
                return "Couldn't reach the connection server. Check your internet connection and try again.";
            case "browser-incompatible":
                return "Your browser doesn't support WebRTC peer connections. Try a recent version of Chrome, Edge, Firefox, or Safari.";
            default:
                return "Something went wrong with the room connection. Click Retry to reconnect.";
        }
    }

    // ---------- PeerJS WebRTC Room Sync ----------
    function clearJoinTimer() {
        if (joinTimer) {
            clearTimeout(joinTimer);
            joinTimer = null;
        }
    }

    function resetPeer() {
        clearJoinTimer();
        hideFriendDrawing();
        if (peer) peer.destroy();
        peer = null;
        hostConn = null;
        guestConns.length = 0;
        isHost = false;
    }

    function handleIncomingData(data, senderConn) {
        if (!data || typeof data !== "object") return;

        if (data.type === "stroke-start" && data.stroke) {
            strokes.push(data.stroke);
            if (data.stroke.points && data.stroke.points.length > 0) {
                drawDot(data.stroke.points[0], data.stroke);
            }
        } else if (data.type === "stroke-batch" && Array.isArray(data.points)) {
            const target = strokes.find((s) => s.id === data.id);
            if (target && data.points.length > 0) {
                const lastKnown = target.points[target.points.length - 1];
                target.points.push(...data.points);
                drawPointsChain(lastKnown, data.points, target);
            }
        } else if (data.type === "drawing-state") {
            if (data.isDrawing) {
                showFriendDrawing(data.sender);
            } else {
                hideFriendDrawing();
            }
        } else if (data.type === "undo" && data.id) {
            strokes = strokes.filter((s) => s.id !== data.id);
            redrawAll();
        } else if (data.type === "clear") {
            strokes = [];
            localStrokeIds = [];
            updateUndoButton();
            redrawAll();
        } else if (data.type === "sync-board" && Array.isArray(data.strokes)) {
            strokes = data.strokes;
            redrawAll();
        } else if (data.type === "chat") {
            appendMessage(data.text, data.sender, false, data.timestamp);
        }

        if (isHost) {
            guestConns.forEach((conn) => {
                if (conn !== senderConn && conn.open) {
                    conn.send(data);
                }
            });
        }
    }

    function broadcast(payload) {
        if (isHost) {
            guestConns.forEach((conn) => {
                if (conn.open) conn.send(payload);
            });
        } else if (hostConn && hostConn.open) {
            hostConn.send(payload);
        }
    }

    function generateRoomCode() {
        const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        let code = "";
        for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
            code += chars[Math.floor(Math.random() * chars.length)];
        }
        return code;
    }

    function createRoom(code = generateRoomCode()) {
        resetPeer();
        clearError();
        isHost = true;
        lastAction = { type: "create", code };
        setStatus("Waiting for a friend", "waiting");

        peer = new Peer(APP_PREFIX + code);

        peer.on("open", () => {
            showRoomInvite(code);
            setStatus("Waiting for a friend", "waiting");
            appendMessage(`Room ${code} is ready! Share the code or click "Copy Link" to invite a friend.`);
        });

        peer.on("connection", (conn) => {
            conn.on("open", () => {
                clearError();
                guestConns.push(conn);
                setStatus("Connected", "connected");
                appendMessage("A friend joined the board!");
                conn.send({ type: "sync-board", strokes });
            });

            conn.on("data", (data) => handleIncomingData(data, conn));

            conn.on("close", () => {
                const idx = guestConns.indexOf(conn);
                if (idx !== -1) guestConns.splice(idx, 1);
                hideFriendDrawing();

                if (guestConns.length > 0) {
                    setStatus("Connected", "connected");
                } else {
                    setStatus("Waiting for a friend", "waiting");
                }
                appendMessage("A friend left the board.");
            });
        });

        peer.on("disconnected", () => {
            setStatus("Disconnected", "disconnected");
            showError("Lost connection to the room server. Click Retry to reconnect.", true);
        });

        peer.on("error", (err) => {
            setStatus("Disconnected", "disconnected");
            if (err.type === "unavailable-id") {
                lastAction = { type: "create", code: generateRoomCode() };
            }
            showError(friendlyErrorMessage(err, code), true);
        });
    }

    function joinRoom(rawCode) {
        const code = rawCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        if (code.length !== ROOM_CODE_LENGTH) {
            showError(`Please enter a valid ${ROOM_CODE_LENGTH}-character room code.`, false);
            roomCodeInput.focus();
            return;
        }

        resetPeer();
        clearError();
        roomCodeInput.value = code;
        lastAction = { type: "join", code };
        setStatus("Waiting for a friend", "waiting");

        peer = new Peer();

        joinTimer = setTimeout(() => {
            if (!hostConn || !hostConn.open) {
                setStatus("Disconnected", "disconnected");
                showError(`Timed out trying to join room "${code}". Make sure your friend has the room open, then click Retry.`, true);
            }
        }, JOIN_TIMEOUT_MS);

        peer.on("open", () => {
            hostConn = peer.connect(APP_PREFIX + code, { reliable: true });

            hostConn.on("open", () => {
                clearJoinTimer();
                clearError();
                showRoomInvite(code);
                setStatus("Connected", "connected");
                appendMessage(`Connected to room ${code}!`);
            });

            hostConn.on("data", (data) => handleIncomingData(data, hostConn));

            hostConn.on("close", () => {
                clearJoinTimer();
                hideFriendDrawing();
                setStatus("Disconnected", "disconnected");
                showError("You were disconnected from the room. Click Retry to rejoin.", true);
                appendMessage("Disconnected from the room.");
            });
        });

        peer.on("disconnected", () => {
            clearJoinTimer();
            setStatus("Disconnected", "disconnected");
            showError("Lost connection to the room server. Click Retry to reconnect.", true);
        });

        peer.on("error", (err) => {
            clearJoinTimer();
            setStatus("Disconnected", "disconnected");
            showError(friendlyErrorMessage(err, code), true);
        });
    }

    function leaveRoom() {
        flushPointBatch();
        resetPeer();
        clearError();

        currentRoomCode = "";
        lastAction = null;
        roomCodeInput.value = "";
        inviteGroup.classList.add("hidden");
        setStatus("Solo Mode", "");

        // Remove ?room= from the URL so refreshing doesn't auto-rejoin
        try {
            const url = new URL(window.location.href);
            url.searchParams.delete("room");
            window.history.replaceState({}, "", url.toString());
        } catch {
            // Ignore on restricted file:// origins
        }

        appendMessage("You left the room. You're back in Solo Mode.");
    }

    // Room Controls Events
    createRoomBtn.addEventListener("click", () => createRoom());
    joinRoomBtn.addEventListener("click", () => joinRoom(roomCodeInput.value));
    leaveRoomBtn.addEventListener("click", leaveRoom);

    // Auto-join when 6 characters are entered or pasted
    roomCodeInput.addEventListener("input", () => {
        const cleaned = roomCodeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
        roomCodeInput.value = cleaned;
        if (cleaned.length === ROOM_CODE_LENGTH && cleaned !== currentRoomCode) {
            joinRoom(cleaned);
        }
    });

    roomCodeInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
            e.preventDefault();
            joinRoom(roomCodeInput.value);
        }
    });

    retryBtn.addEventListener("click", () => {
        if (!lastAction) return;
        if (lastAction.type === "create") {
            createRoom(lastAction.code);
        } else {
            joinRoom(lastAction.code);
        }
    });

    // Auto-join from invite link (?room=XXXXXX) on page load
    if (initialRoomParam) {
        const cleaned = initialRoomParam.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        if (cleaned.length === ROOM_CODE_LENGTH) {
            roomCodeInput.value = cleaned;
            joinRoom(cleaned);
        }
    }
})();