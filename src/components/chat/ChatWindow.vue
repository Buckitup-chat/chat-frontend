<template>
  <div class="chat-window d-flex flex-column w-100 h-100"
    @dragenter="onDragEnter" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop"
    @dragstart="onPageDragStart" @dragend="onPageDragEnd">
    <!-- Files dropped anywhere over the dialog send as the attach button does. -->
    <div v-if="dropActive" class="drop-overlay">Drop to send to {{ title }}</div>
    <!-- Header -->
    <!-- A person's dialog: who they are to this account (a contact met in person, a contact
         without the handshake, or someone outside the contacts), and their profile one tap away. -->
    <div v-if="peerDialog" class="chat-header peer-header" :class="`_${peerStatus}`" data-test="peer-header">
      <UiBackToList />
      <div class="peer-main">
      <button type="button" class="peer-profile" :aria-label="`Open ${title}’s profile`" data-test="peer-profile"
        @click="emit('openProfile')">
        <span class="peer-avatar">
          <img v-if="avatarUrl" :src="avatarUrl" alt="" @error="(event) => (event.target.src = defaultAvatar)" />
          <Avatar v-else-if="avatarHash" :name="avatarHash" variant="bauhaus" :size="40" />
        </span>
        <span class="peer-names">
          <span class="peer-name-line">
            <span class="peer-name">{{ title }}</span>
            <span class="peer-id" data-test="peer-short-id">[{{ peerShortId }}]</span>
            <span v-if="peerStatus === 'confirmed'" class="peer-met-icon" role="img" aria-label="Met in person"><UiIcon name="shield" :size="20" /></span>
          </span>
          <span v-if="peerStatus === 'confirmed'" class="peer-status _met" data-test="peer-status">Met in person</span>
          <span v-else-if="peerStatus === 'stranger'" class="peer-status" data-test="peer-status">Not in your contacts</span>
          <!-- The handshake chip's line: the chip is a button of its own, laid over this space. -->
          <span v-else-if="peerStatus === 'contact'" class="peer-status _chip-slot" aria-hidden="true"></span>
        </span>
      </button>
      <!-- Saved without the in-person handshake: the way to do it, under the name but apart from the profile button. -->
      <button v-if="peerStatus === 'contact'" type="button" class="handshake-chip" aria-label="Handshake not done. Scan to confirm"
        data-test="peer-handshake" @click="emit('confirmHandshake')">
        <UiIcon name="qr" :size="14" />Handshake not done<UiIcon name="chevronRight" :size="14" />
      </button>
      </div>
      <button v-if="peerStatus === 'stranger'" type="button" class="peer-add" :disabled="addingContact" data-test="peer-add"
        :aria-label="`Add ${title} to contacts`" @click="emit('addContact')">
        <UiIcon name="personAdd" :size="18" />Add
      </button>
      <slot name="header-actions"></slot>
      <button v-if="capabilities.checkpoints" type="button" class="checkpoint-btn" title="Sign a checkpoint of this dialog's history"
        aria-label="Sign a checkpoint" :disabled="checkpointSigning" @click="emit('createCheckpoint')"><i class="_icon_checkpoint"></i></button>
      <!-- Only a contact confirmed in person can be asked (pq_recovery_shares § Inviting). -->
      <button v-if="canInvite" type="button" class="btn btn-light btn-sm rounded-pill" title="Ask to be your guardian"
        aria-label="Ask to be your guardian" :disabled="inviting" @click="emit('inviteGuardian')">🛡</button>
      <button v-if="actingAs" type="button" class="acting-as-btn" :class="{ _other: !actingAs.master }"
        :aria-label="`You: ${actingAs.name}. Switch identity`" :title="`You: ${actingAs.name}`" data-test="chat-acting-as"
        @click="emit('switchIdentity')">
        <span class="acting-as-avatar"><Avatar :name="actingAs.userHash" variant="bauhaus" :size="28" /></span>
        <span class="acting-as-label">You</span>
      </button>
    </div>
    <div v-else class="chat-header d-flex align-items-center justify-content-between px-3 py-2 border-bottom">
      <div class="d-flex align-items-center text-dark overflow-hidden">
        <UiBackToList />
        <!-- Avatar -->
        <!-- Tapping the peer's picture opens their photo gallery. -->
        <!-- A note is a chat with yourself: its tile is the notes icon, not a peer's picture. -->
        <div v-if="avatarIcon" class="note-tile bg-secondary rounded-circle me-2 d-flex align-items-center justify-content-center"
          style="width: 40px; height: 40px; flex-shrink: 0;"><i :class="`_icon_${avatarIcon}`" class="bg-white"></i></div>
        <div v-else
          class="avatar bg-secondary rounded-circle me-2 d-flex align-items-center justify-content-center overflow-hidden"
          :class="{ _pointer: peerHash }" :role="peerHash ? 'button' : undefined"
          style="width: 40px; height: 40px; flex-shrink: 0;"
          @click="peerHash && emit('showAvatar', { senderHash: peerHash })">
          <img loading="lazy" v-if="avatarUrl" :src="avatarUrl" @error="(event) => (event.target.src = defaultAvatar)"
            style="width: 100%; height: 100%; object-fit: cover;" />
          <Avatar v-else-if="avatarHash" :name="avatarHash" variant="bauhaus" style="width: 100%; height: 100%;" />
        </div>
        <div class="fw-bold fs-5 text-truncate">{{ title }}</div>
      </div>
      <div class="d-flex align-items-center flex-shrink-0 ms-2">
        <slot name="header-actions"></slot>
        <!-- Rooms mount this component too and bind no checkpoint handler;
             without a peer there is no dialog to attest. -->
        <button v-if="peerHash && capabilities.checkpoints" type="button" class="checkpoint-btn me-2" title="Sign a checkpoint of this dialog's history"
          :disabled="checkpointSigning" @click="emit('createCheckpoint')"><i class="_icon_checkpoint"></i>Checkpoint</button>
        <!-- Only a contact confirmed in person can be asked (pq_recovery_shares § Inviting). -->
        <button v-if="peerHash && capabilities.contact && canInvite" type="button" class="btn btn-light btn-sm rounded-pill me-2" title="Ask to be your guardian"
          :disabled="inviting" @click="emit('inviteGuardian')">🛡</button>
        <!-- Who writes here: the identity the app acts as, and the way to the switcher. -->
        <button v-if="actingAs" type="button" class="acting-as-btn" :class="{ _other: !actingAs.master }"
          :aria-label="`You: ${actingAs.name}. Switch identity`" :title="`You: ${actingAs.name}`" data-test="chat-acting-as"
          @click="emit('switchIdentity')">
          <span class="acting-as-avatar"><Avatar :name="actingAs.userHash" variant="bauhaus" :size="28" /></span>
          <span class="acting-as-label">You</span>
        </button>
      </div>
    </div>

    <!-- Messages Area -->
    <div class="chat-body flex-grow-1 p-3 overflow-y-auto" :class="peerDialog ? `_peer _${peerStatus}` : ''" ref="messagesContainer">
      <!-- The other side's key was never checked in person. -->
      <div v-if="peerDialog && peerStatus !== 'confirmed'" class="handshake-notice" role="note" data-test="handshake-notice">
        The counterparty is not confirmed by a handshake
      </div>
      <!-- A short dialog sits above the composer, under the notice. -->
      <div v-if="peerDialog" class="chat-spacer" aria-hidden="true"></div>
      <template v-for="msg in visibleMessages" :key="msg.id">
        <div class="message-wrapper d-flex mb-3"
        :class="msg.isMine ? 'justify-content-end' : 'justify-content-start'">
        <div class="message-bubble p-2 rounded-3 shadow-sm"
          :data-msg-id="msg.id"
          :class="[msg.isMine ? 'message-mine' : 'message-peer', {
            'message-pending': msg._syncStatus && msg._syncStatus !== 'synced' && msg._syncStatus !== 'error',
            'message-error': msg._syncStatus === 'error',
            'message-unplaced': msg._verify === 'waiting' || msg._verify === 'blocked',
            'message-editing': editingMessageId === msg.id,
          }]"
          @contextmenu="openContextMenu($event, msg)"
          @touchstart="startLongPress($event, msg)" @touchend="cancelLongPress"
          @touchmove="cancelLongPress" @touchcancel="cancelLongPress">
          <div v-if="!msg.isMine && showAuthorName" class="fw-bold text-muted mb-1" style="font-size: 0.8rem;">
            {{ msg.authorName }}
          </div>
          <div v-if="editingMessageId === msg.id" class="message-edit">
            <textarea v-model="editingText" v-edit-box class="form-control form-control-sm mb-1" rows="2"
              @input="fitEditTextarea($event.target)" @keydown.enter.exact.prevent="saveEdit" @keydown.esc.prevent="cancelEdit"></textarea>
            <div class="d-flex gap-1 justify-content-end">
              <button type="button" class="btn btn-sm btn-light" @click="cancelEdit">Cancel</button>
              <button type="button" class="btn btn-sm btn-primary" @click="saveEdit">Save</button>
            </div>
          </div>
          <div v-else>
            <!-- Quotes render from their own snapshot (the reply carries the
                 cited content), so they work even when the original never
                 arrived or was deleted — the jump just degrades honestly. -->
            <div v-for="(q, qi) in quotesOf(msg)" :key="qi" class="msg-quote"
              :class="{ '_historic': quoteOriginalDeleted(q) }">
              <div class="msg-quote-bar"></div>
              <div class="msg-quote-body">
                <div role="button" @click="jumpToMessage(q.messageId)">
                  <div class="msg-quote-author">{{ quoteAuthorName(q.authorHash) }}</div>
                  <div class="msg-quote-text">{{ quotePreview(q) }}</div>
                </div>
                <div v-if="quoteOriginalDeleted(q)" class="msg-quote-note">original deleted by author</div>
                <div v-else-if="!quoteOriginalPresent(q)" class="msg-quote-note"><span class="msg-quote-dot"></span>original not synced yet</div>
                <!-- card 4: nearest quote only, the rest behind a counter -->
                <div v-if="nestedCount(q) && !expandedQuotes.has(quoteKey(msg, qi))"
                  class="msg-quote-nested-note" role="button" @click.stop="toggleQuoteChain(msg, qi)">
                  ⤷ {{ nestedCount(q) }} more {{ nestedCount(q) === 1 ? 'quote' : 'quotes' }} inside
                </div>
                <template v-else-if="nestedCount(q)">
                  <div v-for="(link, depth) in quoteChain(q).slice(1, MAX_QUOTE_DEPTH)" :key="depth"
                    class="msg-quote-level" :class="'_d' + (depth + 2)" role="button"
                    @click.stop="jumpToMessage(link.messageId)">
                    <div class="msg-quote-level-bar"></div>
                    <div>
                      <div class="msg-quote-author">{{ quoteAuthorName(link.authorHash) }}</div>
                      <div class="msg-quote-text">{{ quotePreview(link) }}</div>
                    </div>
                  </div>
                  <div v-if="quoteChain(q).length > MAX_QUOTE_DEPTH" class="msg-quote-nested-note">
                    …{{ quoteChain(q).length - MAX_QUOTE_DEPTH }} deeper
                  </div>
                  <div class="msg-quote-nested-note" role="button" @click.stop="toggleQuoteChain(msg, qi)">collapse</div>
                </template>
              </div>
            </div>
            <!-- §1.4 video: ThumbHash frame with a play button; playback
                 starts on the first chunk. The bar underneath is two-layer —
                 played over the buffer the browser has actually decrypted. -->
            <div v-for="a in noteAttachmentsOf(msg)" :key="a.fileId" class="msg-file _note_attachment">
              <span class="msg-file-icon">📄</span>
              <div class="msg-file-body">
                <div class="msg-file-name">{{ a.name }}</div>
                <div class="msg-file-meta">Attachments in notes are not supported yet</div>
              </div>
            </div>
            <div v-for="v in videosOf(msg)" :key="v.fileId" class="msg-video">
              <div class="msg-video-frame" :style="{ aspectRatio: v.widthAspect + ' / ' + v.heightAspect }"
                :role="videos[fileKey(v)]?.url ? undefined : 'button'"
                @click="!refusedFile(v) && !videos[fileKey(v)]?.url && videos[fileKey(v)]?.status !== 'opening' && emit('playVideo', v)">
                <img v-if="thumbDataUrl(v)" class="msg-image-blur" :src="thumbDataUrl(v)" alt="" />
                <video v-if="videos[fileKey(v)]?.url" class="msg-video-el"
                  :src="videos[fileKey(v)].url" controls playsinline
                  @loadedmetadata="restoreVideoPosition(v.fileId, $event)"
                  @timeupdate="onVideoTime(v.fileId, $event)"
                  @progress="onVideoTime(v.fileId, $event)"></video>
                <div v-else-if="videos[fileKey(v)]?.status === 'opening'" class="msg-video-play" aria-hidden="true">
                  <span class="msg-video-spinner"></span>
                </div>
                <div v-else class="msg-video-play" aria-hidden="true">
                  <span class="msg-video-triangle"></span>
                </div>
                <div v-if="refusedFile(v)" class="msg-image-progress _err">This video could not be verified</div>
                <div v-else-if="videos[fileKey(v)]?.status === 'error'" class="msg-image-progress _err">
                  video failed — tap to retry
                </div>
                <!-- Duration travels in the envelope (07 §"video" pos 7), so the
                     badge shows before any chunk arrives; while playing the
                     native controls own the timeline. -->
                <span v-if="!videos[fileKey(v)]?.url && v.durationSeconds" class="msg-video-duration">
                  {{ fmtDuration(v.durationSeconds) }}
                </span>
                <button type="button" class="msg-media-state" title="File state" @click.stop="emit('showFileState', v, msg)"><i class="_icon_info"></i></button>
              </div>
              <!-- ONE bar, one meaning: download progress. It appears on tap,
                   grows with the chunks regardless of playback (the player's
                   own controls already show the timeline), and leaves at
                   100%. -->
              <div v-if="downloadingVideo(videos[fileKey(v)])" class="msg-video-load">
                <div class="msg-video-load-fill" :style="{ width: loadPercent(videos[fileKey(v)]) + '%' }"></div>
              </div>
            </div>

            <!-- §1.3 single picture: the box is reserved from the aspect
                 ratio in the message and filled with the ThumbHash blur, so
                 the bubble does not jump when the bytes land. -->
            <div v-if="imagesOf(msg).length === 1" class="msg-image"
              :style="{ aspectRatio: imagesOf(msg)[0].widthAspect + ' / ' + imagesOf(msg)[0].heightAspect }"
              @click="openLightbox(msg, 0)">
              <img v-if="thumbDataUrl(imagesOf(msg)[0])" class="msg-image-blur" :src="thumbDataUrl(imagesOf(msg)[0])" alt="" />
              <img v-if="images[fileKey(imagesOf(msg)[0])]?.url" class="msg-image-full"
                :src="images[fileKey(imagesOf(msg)[0])].url" :alt="imagesOf(msg)[0].name" />
              <div v-if="refusedFile(imagesOf(msg)[0])" class="msg-image-progress _err">This image could not be verified</div>
              <div v-else-if="images[fileKey(imagesOf(msg)[0])]?.status === 'downloading'" class="msg-image-progress">
                {{ images[fileKey(imagesOf(msg)[0])].done }} / {{ images[fileKey(imagesOf(msg)[0])].total }} chunks
              </div>
              <div v-else-if="images[fileKey(imagesOf(msg)[0])]?.status === 'error'" class="msg-image-progress _err">
                image failed — tap to retry
              </div>
              <button type="button" class="msg-media-state" title="File state" @click.stop="emit('showFileState', imagesOf(msg)[0], msg)"><i class="_icon_info"></i></button>
            </div>

            <!-- §1.6 grid: one bubble, 3px gutters, outer corners inherit the
                 bubble radius. Past four, the rest hide under a +N that opens
                 the carousel. -->
            <div v-else-if="imagesOf(msg).length > 1" class="msg-gallery"
              :class="'_n' + Math.min(imagesOf(msg).length, 4)">
              <div v-for="(im, i) in visibleImages(msg)" :key="im.fileId" class="msg-gallery-cell"
                @click="openLightbox(msg, i)">
                <img v-if="thumbDataUrl(im)" class="msg-image-blur" :src="thumbDataUrl(im)" alt="" />
                <img v-if="images[fileKey(im)]?.url" class="msg-image-full" :src="images[fileKey(im)].url" :alt="im.name" />
                <div v-if="refusedFile(im)" class="msg-image-progress _err">could not be verified</div>
                <button type="button" class="msg-media-state" title="File state" @click.stop="emit('showFileState', im, msg)"><i class="_icon_info"></i></button>
                <div v-if="overflowCount(msg) && i === visibleImages(msg).length - 1" class="msg-gallery-more">
                  +{{ overflowCount(msg) }}
                </div>
              </div>
            </div>

            <!-- §1.5 file row: icon — name — size/state — action. Progress is
                 chunks, never guessed percentages (§2.1). -->
            <template v-for="f in filesOf(msg)" :key="f.fileId">
            <div class="msg-file">
              <span class="msg-file-icon">📄</span>
              <!-- Screen 05 opens from the row body; the download button keeps
                   its own tap. -->
              <div class="msg-file-body" role="button" tabindex="0" title="File state"
                :aria-label="`File state for ${f.name}`"
                @click="emit('showFileState', f, msg)"
                @keydown.enter.prevent="emit('showFileState', f, msg)"
                @keydown.space.prevent="emit('showFileState', f, msg)">
                <div class="msg-file-name">{{ f.name }}</div>
                <div class="msg-file-meta">
                  <template v-if="refusedFile(f)">
                    {{ fileSize(f.size) }} · <span class="msg-file-err">This file could not be verified</span>
                  </template>
                  <template v-else-if="downloads[fileKey(f)]?.status === 'downloading'">
                    {{ fileSize(f.size) }} · chunk {{ downloads[fileKey(f)].done }} of {{ downloads[fileKey(f)].total }}
                  </template>
                  <template v-else-if="keeping[fileKey(f)]">
                    {{ fileSize(f.size) }} · keeping<template v-if="keeping[fileKey(f)].total">, chunk {{ keeping[fileKey(f)].done }} of {{ keeping[fileKey(f)].total }}</template>
                  </template>
                  <!-- Keep on this device: the copy and where else the file still is. -->
                  <template v-else-if="kept[fileKey(f)] && msg._deleted">
                    {{ fileSize(f.size) }} · message deleted, copy kept on this device
                  </template>
                  <template v-else-if="kept[fileKey(f)] && deletedOnServer(f)">
                    {{ fileSize(f.size) }} · kept · deleted on the server, only this device has it
                  </template>
                  <template v-else-if="deletedOnServer(f)">
                    {{ fileSize(f.size) }} · deleted by the sender
                  </template>
                  <template v-else-if="downloads[fileKey(f)]?.status === 'error'">
                    {{ fileSize(f.size) }} · <span class="msg-file-err">download failed — tap to retry</span>
                  </template>
                  <template v-else-if="downloads[fileKey(f)]?.status === 'done'">
                    {{ fileSize(f.size) }} · saved<template v-if="kept[fileKey(f)]"> · kept on this device</template>
                  </template>
                  <template v-else-if="kept[fileKey(f)]">{{ fileSize(f.size) }} · kept on this device</template>
                  <template v-else>{{ fileSize(f.size) }}</template>
                  <span class="msg-file-state-marker" aria-hidden="true"><i class="_icon_info"></i></span>
                </div>
              </div>
              <template v-if="!refusedFile(f) && (kept[fileKey(f)] || !deletedOnServer(f))">
                <template v-if="playableAudioType(f)">
                  <span v-if="audios[fileKey(f)]?.status === 'loading'" class="msg-file-spinner" title="Loading audio"></span>
                  <button v-else-if="audios[fileKey(f)]?.status !== 'ready'" type="button"
                    class="msg-file-action msg-audio-toggle" title="Play" @click="playAudio(f)">
                    <svg class="msg-audio-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 3.5v9l7-4.5z" /></svg>
                  </button>
                </template>
                <button v-if="downloads[fileKey(f)]?.status !== 'downloading'" type="button"
                  class="msg-file-action" @click="emit('downloadFile', f)"
                  :title="downloads[fileKey(f)]?.status === 'done' ? 'Download again' : 'Download and decrypt'">⭳</button>
                <span v-else class="msg-file-spinner"></span>
              </template>
            </div>

            <!-- Audio plays from its decrypted bytes, fetched on Play only. -->
            <template v-if="playableAudioType(f) && !refusedFile(f)">
              <div v-if="audios[fileKey(f)]?.status === 'loading'" class="msg-audio-note">
                Loading audio<template v-if="audios[fileKey(f)].total"> · chunk {{ audios[fileKey(f)].done }} of {{ audios[fileKey(f)].total }}</template>
              </div>
              <div v-else-if="audios[fileKey(f)]?.status === 'error'" class="msg-audio-note msg-file-err">
                {{ audios[fileKey(f)].message }}
              </div>
              <template v-else-if="audios[fileKey(f)]?.status === 'ready'">
                <audio :ref="(el) => setAudioElement(fileKey(f), el)" preload="auto" :src="audios[fileKey(f)].url"
                  @loadedmetadata="trackAudio(fileKey(f), $event)" @durationchange="trackAudio(fileKey(f), $event)"
                  @timeupdate="trackAudio(fileKey(f), $event)" @play="trackAudio(fileKey(f), $event)"
                  @pause="trackAudio(fileKey(f), $event)" @ended="trackAudio(fileKey(f), $event)"
                  @error="audioErrors = { ...audioErrors, [fileKey(f)]: true }"></audio>
                <div class="msg-audio-player">
                  <button type="button" class="msg-file-action msg-audio-toggle"
                    :title="audioPlayback[fileKey(f)]?.playing ? 'Pause' : 'Play'"
                    @click="toggleAudio(fileKey(f))">
                    <svg v-if="audioPlayback[fileKey(f)]?.playing" class="msg-audio-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 3.5h2.5v9H4.5zM9 3.5h2.5v9H9z" /></svg>
                    <svg v-else class="msg-audio-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 3.5v9l7-4.5z" /></svg>
                  </button>
                  <input type="range" class="msg-audio-seek" min="0" step="1"
                    :max="audioPlayback[fileKey(f)]?.duration || 0" :value="audioPlayback[fileKey(f)]?.current || 0"
                    :disabled="!audioPlayback[fileKey(f)]?.duration"
                    :aria-label="'Seek in ' + f.name"
                    :aria-valuetext="fmtTime(audioPlayback[fileKey(f)]?.current) + ' of ' + fmtTime(audioPlayback[fileKey(f)]?.duration)"
                    @input="seekAudio(fileKey(f), $event.target.value)" />
                  <span class="msg-audio-time">
                    {{ fmtTime(audioPlayback[fileKey(f)]?.current) }} / {{ fmtTime(audioPlayback[fileKey(f)]?.duration) }}
                  </span>
                </div>
                <div v-if="audioErrors[fileKey(f)]" class="msg-audio-note msg-file-err">
                  This browser cannot play this file. Download it instead.
                </div>
              </template>
            </template>

            <!-- §2.4 availability. Partial is a normal state in a network with
                 no internet, so: no red, no warning icon, and the wording says
                 the rest is coming rather than that the file is unavailable. -->
            <div v-if="partial(f)" class="msg-availability">
              <div class="msg-chunks">
                <span v-for="i in partial(f).total" :key="i" class="msg-chunk"
                  :class="{ _have: i <= partial(f).present }"></span>
              </div>
              <div class="msg-availability-foot">
                <span class="msg-availability-note">
                  {{ partial(f).present }} of {{ partial(f).total }} chunks here · arrives later
                </span>
                <button type="button" class="msg-availability-btn" @click="emit('downloadFile', f)">Try again</button>
              </div>
            </div>
            </template>
            <!-- Signed DAG checkpoint: a compact marker, not a text bubble.
                 Tap asks the page to verify + compare against current state. -->
            <button v-for="(cp, ci) in checkpointsOf(msg)" :key="'cp' + ci" type="button"
              class="msg-checkpoint" @click="emit('checkpointInfo', { part: cp, messageId: msg.id })">
              <i class="_icon_checkpoint"></i>History checkpoint · tap to compare
            </button>
            <RecoveryShareCard v-if="shares[msg.id] && shares[msg.id].kind !== 'holding'" :view="shares[msg.id]" :peer-name="title"
              :busy="givingBack" @give-back="(key) => emit('giveBackShare', key)" />
            <RecoveryHoldingLine v-else-if="shares[msg.id]" :view="shares[msg.id]" :peer-name="title" />
            <RecoveryInviteCard v-else-if="invites[msg.id]" :view="invites[msg.id]" :peer-name="title" :busy="inviting"
              @answer="(answer) => emit('answerInvite', answer)" />
            <div v-else-if="msg._deleted" class="message-text fst-italic text-muted">Message deleted</div>
            <div v-else class="message-text text-break">
              {{ msg.text }}
            </div>
            <!-- §4.2: admitted but causally unplaced — say why, quietly. -->
            <div v-if="msg._verify === 'waiting'" class="msg-unplaced-note">waiting for earlier messages…</div>
            <div v-else-if="msg._verify === 'blocked'" class="msg-unplaced-note msg-blocked-note">can't be placed: it follows a message that failed verification</div>
          </div>
          <div v-if="capabilities.reactions && reactions[msg.id] && Object.keys(reactions[msg.id]).length > 0"
            class="reactions-container d-flex flex-wrap gap-1 mt-1">
            <button v-for="(data, emoji) in reactions[msg.id]" :key="emoji" type="button"
              class="reaction-badge btn btn-sm p-0 px-2 rounded-pill d-inline-flex align-items-center"
              :class="{
                'reaction-mine': data.hasMine,
                'reaction-pending': data.status === 'sending' || data.status === 'syncing',
                'reaction-error': data.status === 'error'
              }"
              @click="handleReactionClick(msg.id, emoji)"
              :title="data.status === 'error' ? 'Not synced — click to retry' : (data.hasMine ? 'Remove' : 'React')">
              <span class="reaction-emoji">{{ emoji }}</span>
              <span v-if="data.count > 1" class="reaction-count ms-1">{{ data.count }}</span>
            </button>
          </div>
          <div class="message-time text-end mt-1" :class="msg.isMine ? 'text-dark' : 'text-muted'">
            {{ msg.timestamp }}
            <!-- §4.3: ◌ stored locally → pale ✓ in flight → ✓ server-accepted
                 → ✓✓ the peer's delivery receipt landed. A delivered deletion
                 gets a tombstone rather than ✓✓: what reached the peer is the
                 retraction, so saying "delivered" about the message would name
                 the wrong thing. ↻ = durably queued in the outbox, or an
                 intent kept for recovery before it got there; 🔒 = waiting
                 for the vault; ⏳ = waiting for the device owner's approval;
                 ! only for a permanent rejection. -->
            <!-- a terminal verification failure outranks any transport ✓ -->
            <span v-if="msg._verify === 'blocked' || (msg._verify === 'invalid' && msg._verifyTerminal)" class="sync-status error" title="Delivered, but it failed verification in this conversation">!</span>
            <span v-else-if="msg._syncStatus === 'sending'" class="sync-status local" title="Saved locally">◌</span>
            <span v-else-if="msg._syncStatus === 'syncing'" class="sync-status pending" title="Sending…">✓</span>
            <span v-else-if="msg._syncStatus === 'queued'" class="sync-status local" title="Queued — will retry automatically">↻</span>
            <span v-else-if="msg._syncStatus === 'awaiting_unlock'" class="sync-status local" title="Waiting for unlock">🔒</span>
            <span v-else-if="msg._syncStatus === 'awaiting_approval'" class="sync-status local" title="Saved on this device — sent once the device owner approves your account">⏳</span>
            <span v-else-if="msg._syncStatus === 'awaiting_recovery'" class="sync-status local" title="Not sent yet — kept on this device, retried on reconnect or next login">↻</span>
            <span v-else-if="msg._syncStatus === 'synced' && msg._deliveredToPeers"
              :class="['sync-status', msg._deleted ? 'tombstone' : 'delivered']"
              :title="msg._deleted ? 'Deletion delivered to the recipient' : 'Delivered to the recipient'">{{ msg._deleted ? '🪦' : '✓✓' }}</span>
            <span v-else-if="msg._syncStatus === 'synced'" class="sync-status synced" title="Accepted by server">✓</span>
            <span v-else-if="msg._syncStatus === 'error'" class="sync-status error" title="Rejected — not sent">!</span>
            <span v-if="msg._raw && msg._raw.parent_sign_hash" class="msg-edited" role="button"
              title="Show edit history"
              @click.stop="emit('showHistory', msg.id)">edited<template v-if="versionCountOf(msg)"> · {{ versionCountOf(msg) }}</template></span>
            <!-- A versioned edit that the server did not accept: others still
                 see the previous revision, so say so instead of showing the
                 attempted text as if it had landed. -->
            <span v-if="msg._editStatus === 'syncing' || msg._editStatus === 'awaiting_echo'" class="sync-status pending" title="Saving edit…">✎</span>
            <span v-else-if="msg._editStatus === 'awaiting_unlock'" class="sync-status local" title="Waiting for unlock">🔒</span>
            <span v-else-if="msg._editStatus === 'awaiting_approval'" class="sync-status local" title="Edit saved on this device — sent once the device owner approves your account">✎⏳</span>
            <span v-else-if="msg._editStatus === 'error'" class="sync-status error" title="Edit not saved — others still see the previous version">✎!</span>
            <!-- Read receipts are irreversible and tied to this exact revision,
                 so they are only ever produced by the explicit action below. -->
            <span v-if="msg.isMine && msg._acknowledgedByPeers > 0" class="sync-status acknowledged"
              title="Recipient confirmed reading this version">&#128065;</span>
            <span v-else-if="!msg.isMine && msg._acknowledgedByMe" class="sync-status acknowledged"
              title="You confirmed reading this version">&#128065;</span>
            <span v-else-if="!msg.isMine && msg._acknowledgePending" class="sync-status pending"
              title="Sending confirmation…">&#128065;</span>
          </div>
        </div>
      </div>
      </template>
    </div>

    <!-- Footer / Input: a recovered note is read, never written to. -->
    <div v-if="capabilities.write" class="chat-footer border-top">
      <!-- The transfer panel (screen 10) mounts here from the page, so the
           queue sits where the board puts it: above the input, inside the
           dialog. -->
      <slot name="above-input"></slot>
      <div v-if="replyTo" class="reply-preview d-flex align-items-center gap-2 mb-1 px-2 py-1">
        <div class="msg-quote-bar"></div>
        <div class="flex-grow-1" style="min-width:0">
          <div class="msg-quote-author">{{ quoteAuthorName(replyTo.authorHash) }}</div>
          <div class="msg-quote-text">{{ replyTo.previewText }}</div>
        </div>
        <button type="button" class="btn btn-sm btn-light rounded-circle" @click="cancelReply" title="Cancel reply">✕</button>
      </div>
      <div v-if="dropNotice" class="drop-notice">{{ dropNotice }}</div>
      <form @submit.prevent="submitMessage" class="composer-row m-0">
        <template v-if="canSendFiles">
          <input ref="fileInput" type="file" multiple class="d-none" @change="onFilePicked" />
          <button type="button" class="composer-icon-btn attach-btn" title="Attach a file" aria-label="Attach" @click="fileInput?.click()">
            <i class="_icon_attach" aria-hidden="true"></i>
          </button>
        </template>
        <!-- The pill names who writes: the active identity's picture, ringed when it is not the main account. -->
        <label class="composer-field" :class="{ _identity: actingAs }">
          <span v-if="actingAs" class="composer-avatar" :class="{ _other: !actingAs.master }" aria-hidden="true">
            <Avatar :name="actingAs.userHash" variant="bauhaus" :size="28" />
          </span>
          <input type="text" v-model="newMessage"
            :placeholder="actingAs ? `Message as ${actingAs.name}…` : 'Type a message...'"
            :aria-label="actingAs ? `Message as ${actingAs.name}` : 'Message'" data-test="chat-composer" @paste="onPaste" />
        </label>
        <button type="submit" class="composer-send" aria-label="Send" title="Send" data-test="chat-send">
          <UiIcon name="send" :size="20" />
        </button>
      </form>
    </div>

    <!-- Carousel (board screen 03): every picture in the dialog in feed
         order; arrows walk past message boundaries, the strip doubles as
         "which of these are here". -->
    <GalleryViewer v-if="lightbox && currentFrame" :frames="lightboxFrames" :index="lightbox.index"
      @update:index="jumpLightbox" @close="closeLightbox" />

    <!-- Context Menu -->
    <div v-if="contextMenu" ref="contextMenuRef" class="context-menu"
      :style="{ top: contextMenu.y + 'px', left: contextMenu.x + 'px' }" @click.stop>
      <!-- What the dialog does not take is not offered (dialogCapabilities.ts). -->
      <template v-if="capabilities.reactions">
        <div class="context-menu-reactions">
          <button v-for="emoji in EMOJI_CHOICES" :key="emoji" type="button" class="context-menu-emoji"
            @click="selectEmojiFromContext(emoji)">{{ emoji }}</button>
        </div>
        <div class="context-menu-divider"></div>
      </template>
      <button v-if="capabilities.replies && contextMenuMsg && contextMenuMsg._raw && contextMenuMsg._raw.sign_hash && !contextMenuMsg._deleted"
        type="button" class="context-menu-action" @click="startReply(contextMenuMsg)">
        <i class="_icon_reply icon-inline"></i>Reply
      </button>
      <button v-if="capabilities.write && contextMenuMsg && contextMenuMsg.isMine && contextMenuMsg._syncStatus === 'synced' && !isPhotoOnly(contextMenuMsg) && canEditText(contextMenuMsg.parts || [])" type="button" class="context-menu-action"
        @click="startEdit(contextMenuMsg)">
        <i class="_icon_edit_pen icon-inline"></i>Edit
      </button>
      <button v-if="canAcknowledge" type="button" class="context-menu-action"
        @click="acknowledgeFromContext">
        <i class="_icon_eye icon-inline"></i>Confirm read
      </button>
      <button v-if="contextMenuMsg && contextMenuMsg.isMine && contextMenuMsg._syncStatus === 'synced' && !contextMenuMsg._deleted"
        type="button" class="context-menu-action context-menu-danger" @click="deleteFromContext">
        <i class="_icon_delete icon-inline"></i>Delete
      </button>
      <!-- §4.3 "!": rejected outright — the action is to discard the local copy -->
      <button v-if="contextMenuMsg && contextMenuMsg._optimistic && contextMenuMsg._syncStatus === 'error'"
        type="button" class="context-menu-action context-menu-danger" @click="discardFromContext">
        <i class="_icon_delete icon-inline"></i>Discard failed message
      </button>
      <button type="button" class="context-menu-action" @click="copyMessageText">
        <i class="_icon_copy icon-inline"></i>Copy text
      </button>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue';
import { CONTACT_DIALOG } from '@/lib/data/dialogCapabilities';
import { fileKey } from '@/lib/data/fileKey';
import { fileSize } from '@/utils/formatBytes';
import { contentToText, quoteSnapshot, canEditText } from '@buckitup/pq-client/content';
import UiBackToList from '@/components/ui/UiBackToList.vue';
import UiIcon from '@/components/ui/UiIcon.vue';
import RecoveryInviteCard from './RecoveryInviteCard.vue';
import RecoveryShareCard from './RecoveryShareCard.vue';
import RecoveryHoldingLine from './RecoveryHoldingLine.vue';
import { loadDraft, saveDraft, clearDraft } from '@/lib/data/drafts';
import { playableAudioType } from '@/composables/useAudioPlayback';
import Avatar from 'vue-boring-avatars';
import GalleryViewer from '@/components/GalleryViewer.vue';
import { thumbDataUrl } from '@/lib/data/imageMeta';
import { isAvatarPart, isControlPart } from '@buckitup/pq-client/content';

const defaultAvatar = '/img/profile.webp';

const EMOJI_CHOICES = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🔥', '💯', '👀', '🎉', '👏', '🤔', '😎', '🚀', '✨', '💪'];

const props = defineProps({
  /** The identity the app acts as ({ userHash, name, master }): shown in the header and the composer. */
  actingAs: {
    type: Object,
    default: null,
  },
  title: {
    type: String,
    required: true,
  },
  /**
   * Who the peer of a person's dialog is to this account: 'confirmed' (a contact met in person),
   * 'contact' (saved, handshake not done) or 'stranger' (not a contact). Null in rooms and notes,
   * which keep their own header.
   */
  peerStatus: {
    type: String,
    default: null,
    validator: (value) => value === null || ['confirmed', 'contact', 'stranger'].includes(value),
  },
  /** The peer's short ID as the lists show it, "d2436". */
  peerShortId: {
    type: String,
    default: ''
  },
  /** The peer is being added to contacts: the header's Add waits. */
  addingContact: {
    type: Boolean,
    default: false
  },
  avatarUrl: {
    type: String,
    default: ''
  },
  avatarHash: {
    type: String,
    default: ''
  },
  myHash: {
    type: String,
    default: ''
  },
  /** Peer hash of the open dialog; with myHash it addresses the input draft. */
  peerHash: {
    type: String,
    default: ''
  },
  /** Guardian invitation and reply views by message id (inviteThread.inviteViews). */
  invites: {
    type: Object,
    default: () => ({})
  },
  canInvite: {
    type: Boolean,
    default: false
  },
  /** Backup pieces and their reports by message id (useRecoveryShares.views). */
  shares: {
    type: Object,
    default: () => ({})
  },
  givingBack: {
    type: Boolean,
    default: false
  },
  inviting: {
    type: Boolean,
    default: false
  },
  checkpointSigning: {
    type: Boolean,
    default: false
  },
  versionCounts: {
    type: Object,
    default: () => ({})
  },
  downloads: {
    type: Object,
    default: () => ({})
  },
  images: {
    type: Object,
    default: () => ({})
  },
  availability: {
    type: Object,
    default: () => ({})
  },
  /** fileKey → the entry of a file this account keeps on this device (keptFiles.ts). */
  kept: {
    type: Object,
    default: () => ({})
  },
  /** fileKey → { done, total } while a file is being kept. */
  keeping: {
    type: Object,
    default: () => ({})
  },
  /** message id → kept entries of the files it carried: a deleted message still shows them. */
  keptByMessage: {
    type: Object,
    default: () => ({})
  },
  /** fileKey → true for a file whose manifest or chunks contradict the uploader's signatures (docs/invariants.md §6a). */
  refused: {
    type: Object,
    default: () => ({})
  },
  videos: {
    type: Object,
    default: () => ({})
  },
  audios: {
    type: Object,
    default: () => ({})
  },
  messages: {
    type: Array,
    required: true,
  },
  showAuthorName: {
    type: Boolean,
    default: true
  },
  reactions: {
    type: Object,
    default: () => ({})
  },
  /** (photo, senderHash) → the decrypted profile photo's URL, empty while it is on its way. */
  avatarSrc: {
    type: Function,
    default: () => ''
  },
  /** What this dialog offers (dialogCapabilities.ts): a contact's dialog everything, a note what it takes. */
  capabilities: {
    type: Object,
    default: () => CONTACT_DIALOG
  },
  /** An icon (icons.scss) shown in the header instead of the peer's picture: a dialog with no person on the other side. */
  avatarIcon: {
    type: String,
    default: ''
  },
  /** Which conversation the input draft belongs to, with myHash; the peer hash when absent (a note has none). */
  draftKey: {
    type: String,
    default: ''
  }
});

const emit = defineEmits(['sendMessage', 'toggleReaction', 'editMessage', 'acknowledgeMessage', 'showHistory', 'deleteMessage', 'sendFile', 'downloadFile', 'showImage', 'playVideo', 'playAudio', 'showFileState', 'discardMessage', 'createCheckpoint', 'checkpointInfo', 'showAvatar', 'inviteGuardian', 'answerInvite', 'giveBackShare', 'switchIdentity', 'openProfile', 'addContact', 'confirmHandshake']);

// A person's dialog with its own header: only where the page says who the peer is.
const peerDialog = computed(() => !!(props.peerHash && props.capabilities.contact && props.peerStatus));

const newMessage = ref('');
const messagesContainer = ref(null);
const contextMenu = ref(null);
const contextMenuRef = ref(null);
const editingMessageId = ref(null);
const editingText = ref('');

const contextMenuMsg = computed(() => {
  if (!contextMenu.value) return null;
  return props.messages.find((m) => m.id === contextMenu.value.msgId) || null;
});

// ---------- reply / quotes (design board §1.2) ----------

const replyTo = ref(null); // { messageId, signHash, authorHash, snapshot, previewText }

const startReply = (msg) => {
  // The snapshot travels inside the reply, frozen at citation time — the
  // quote must render even if the original later edits away or deletes.
  replyTo.value = {
    messageId: msg._raw.message_id,
    signHash: msg._raw.sign_hash,
    authorHash: msg._raw.sender_hash,
    // Safe to keep from the start: a reply's snapshot is persisted with the
    // outbox intent, and must not be a second copy of a recovery share.
    snapshot: msg.parts && msg.parts.length ? quoteSnapshot(msg.parts) : [{ kind: 'text', text: msg.text }],
    previewText: msg.text || '…',
  };
  closeContextMenu();
};

const cancelReply = () => { replyTo.value = null; };

const discardFromContext = () => {
  const msg = contextMenuMsg.value;
  closeContextMenu();
  if (msg) emit('discardMessage', msg.id);
};

const deleteFromContext = () => {
  const msg = contextMenuMsg.value;
  closeContextMenu();
  // Deletion is a signed revision others will sync — worth one explicit check.
  if (msg && window.confirm('Delete this message? Peers will see it was deleted.')) {
    emit('deleteMessage', msg.id);
  }
};

const submitMessage = () => {
  if (newMessage.value.trim() !== '') {
    emit('sendMessage', newMessage.value.trim(), replyTo.value);
    newMessage.value = '';
    replyTo.value = null;
    dropDraft();
  }
};

// ---------- drafts: unsent input survives reloads and dialog switches ----------
// Saves are debounced off the keystroke and encrypted at rest (drafts.ts);
// switching dialogs flushes the outgoing dialog's draft before restoring the
// incoming one's.

const DRAFT_DEBOUNCE_MS = 300;
let draftTimer = null;
// Blocks saves until the stored draft has been restored, so an in-flight load
// cannot be overwritten by a save of the still-empty input.
let draftRestored = false;

const draftOf = () => props.draftKey || props.peerHash;

const persistDraft = (userHash, peerHash) => {
  saveDraft(userHash, peerHash, { text: newMessage.value, replyTo: replyTo.value, savedAt: Date.now() });
};

const flushDraft = (userHash = props.myHash, peerHash = draftOf()) => {
  clearTimeout(draftTimer);
  if (draftRestored) persistDraft(userHash, peerHash);
};

const dropDraft = () => {
  clearTimeout(draftTimer);
  clearDraft(props.myHash, draftOf());
};

const restoreDraft = async () => {
  draftRestored = false;
  const forPeer = draftOf();
  const typedBefore = newMessage.value;
  const draft = await loadDraft(props.myHash, forPeer);
  if (forPeer !== draftOf()) return; // dialog changed under the await
  draftRestored = true;
  // Keystrokes that landed while the load was in flight beat the stored copy
  // — a restore must never eat live typing.
  if (newMessage.value !== typedBefore) return;
  newMessage.value = draft?.text ?? '';
  replyTo.value = draft?.replyTo ?? null;
};

watch([newMessage, replyTo], () => {
  if (!draftRestored) return;
  clearTimeout(draftTimer);
  const [userHash, peerHash] = [props.myHash, draftOf()];
  draftTimer = setTimeout(() => persistDraft(userHash, peerHash), DRAFT_DEBOUNCE_MS);
});

watch(() => [props.myHash, draftOf()], (_now, [oldUser, oldPeer]) => {
  flushDraft(oldUser, oldPeer);
  restoreDraft();
});

// A hard unload gives no time for the debounce; fire the write and let the
// browser finish what it can — at worst one debounce window is lost.
const flushDraftOnUnload = () => flushDraft();

const versionCountOf = (msg) => props.versionCounts[msg.id] || 0;

const quotesOf = (msg) => (msg.parts || []).filter((p) => p.kind === 'quote');

// ---------- nested quotes (board §1.2, card 4) ----------
// The feed shows only the nearest quote plus "N more inside"; the chain
// expands inside the same bubble, levels marked by a thinner, lighter bar
// and a step-smaller font. Never auto-expanded — the feed must not turn
// into an email thread.

/** The chain of quotes under q: [q, inner, inner-inner, …]. */
const quoteChain = (q) => {
  const chain = [q];
  let cur = q;
  for (;;) {
    const inner = (cur.snapshot || []).find((p) => p.kind === 'quote');
    if (!inner) break;
    chain.push(inner);
    cur = inner;
  }
  return chain;
};
const nestedCount = (q) => quoteChain(q).length - 1;

const MAX_QUOTE_DEPTH = 3;
const expandedQuotes = ref(new Set());
const quoteKey = (msg, qi) => `${msg.id}|${qi}`;
const toggleQuoteChain = (msg, qi) => {
  const next = new Set(expandedQuotes.value);
  const key = quoteKey(msg, qi);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  expandedQuotes.value = next;
};
// A deleted message carries no parts; the copies this account kept of its
// files stand in for them, as file rows that open from this device (a kept
// entry is a file part with more fields).
const filesOf = (msg) => (!props.capabilities.attachments ? [] : msg._deleted
  ? props.keptByMessage[msg.id] || []
  : (msg.parts || []).filter((p) => p.kind === 'file'));

// A dialog that takes no attachments (a note: SDK 1.4.0) shows none of its
// own: one written by another client is named, never fetched.
const NOTE_ATTACHMENT_KINDS = new Set(['file', 'image', 'video']);
const noteAttachmentsOf = (msg) => (!props.capabilities.attachments && !msg._deleted
  ? (msg.parts || []).filter((p) => NOTE_ATTACHMENT_KINDS.has(p.kind))
  : []);

const audioElements = new Map();
const playWhenReady = new Set();
const audioErrors = ref({});
const setAudioElement = (fileId, el) => {
  if (el) audioElements.set(fileId, el);
  else audioElements.delete(fileId);
};
const playAudio = (part) => {
  playWhenReady.add(fileKey(part));
  audioErrors.value = { ...audioErrors.value, [fileKey(part)]: false };
  emit('playAudio', part);
};
watch(() => props.audios, async (audios) => {
  for (const id of [...playWhenReady]) {
    const status = audios[id]?.status;
    if (status === 'loading') continue;
    playWhenReady.delete(id);
    if (status !== 'ready') continue;
    await nextTick();
    audioElements.get(id)?.play()?.catch?.(() => {});
  }
  if (!Object.keys(audios).length) {
    if (Object.keys(audioErrors.value).length) audioErrors.value = {};
    if (Object.keys(audioPlayback.value).length) audioPlayback.value = {};
  }
});

const audioPlayback = ref({});
const trackAudio = (fileId, event) => {
  const el = event.target;
  audioPlayback.value = {
    ...audioPlayback.value,
    [fileId]: {
      current: el.currentTime || 0,
      duration: Number.isFinite(el.duration) ? el.duration : 0,
      playing: !el.paused && !el.ended,
    },
  };
};
const toggleAudio = (fileId) => {
  const el = audioElements.get(fileId);
  if (!el) return;
  if (el.paused) el.play()?.catch?.(() => {});
  else el.pause();
};
const seekAudio = (fileId, value) => {
  const el = audioElements.get(fileId);
  if (!el) return;
  el.currentTime = Number(value);
  audioPlayback.value = { ...audioPlayback.value, [fileId]: { ...audioPlayback.value[fileId], current: el.currentTime } };
};
const fmtTime = (seconds) => {
  const s = Math.max(0, Math.floor(seconds || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const checkpointsOf = (msg) => (msg.parts || []).filter((p) => p.kind === 'checkpoint');

/** Availability only shows while it is genuinely partial — a complete file
 *  needs no explanation, and an unknown manifest is not a claim to make. */
const partial = (part) => {
  const a = props.availability[fileKey(part)];
  // A kept file is whole on this device, whatever the node holds.
  if (!a || a.unknown || a.deleted || !a.total || props.kept[fileKey(part)]) return null;
  return a.present < a.total ? a : null;
};
/** A file whose manifest or chunks contradict the uploader's signatures:
 *  refused, so no download button — another attempt gets the same answer. */
const refusedFile = (part) => !!props.refused[fileKey(part)];
/** The uploader deleted the file: its manifest says so (a download answered so is recorded there too). */
const deletedOnServer = (part) => !!props.availability[fileKey(part)]?.deleted;
const imagesOf = (msg) => (!props.capabilities.attachments ? [] : (msg.parts || []).filter((p) => p.kind === 'image'));
const videosOf = (msg) => (!props.capabilities.attachments ? [] : (msg.parts || []).filter((p) => p.kind === 'video'));

// Two layers, both read off the element itself: how far playback got, and
// how much the browser actually holds decrypted.
const videoState = ref({});
const fmtDuration = (seconds) => {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};
const loadPercent = (v) => (v?.total ? Math.round((v.done / v.total) * 100) : 0);
// Visible from the tap until the whole file is here; playback state is none
// of this bar's business.
const downloadingVideo = (v) => !!v && (v.status === 'opening' || (v.partial && (!v.total || v.done < v.total)));

// When the full file replaces a playing prefix, the element reloads — put the
// viewer back where they were instead of restarting the clip.
const restoreVideoPosition = (fileId, event) => {
  const el = event.target;
  const saved = videoState.value[fileId]?.lastTime;
  if (saved && el.duration && saved < el.duration) {
    el.currentTime = saved;
    if (videoState.value[fileId]?.wasPlaying) el.play().catch(() => {});
  }
  onVideoTime(fileId, event);
};

const onVideoTime = (fileId, event) => {
  const el = event.target;
  if (!el?.duration || !isFinite(el.duration)) return;
  // Only the position survives here — it is what the src swap restores.
  videoState.value = {
    ...videoState.value,
    [fileId]: { lastTime: el.currentTime, wasPlaying: !el.paused },
  };
};



// Past four previews the rest live behind the +N counter (§1.6).
const MAX_TILES = 4;
const visibleImages = (msg) => imagesOf(msg).slice(0, MAX_TILES);
const overflowCount = (msg) => Math.max(0, imagesOf(msg).length - MAX_TILES);

// Every picture in the dialog, in feed order — the carousel walks this, so
// stepping continues into neighbouring messages instead of stopping at the
// bubble's edge. Computed off the live message list: frames that arrive
// while the carousel is open join it.
const allDialogImages = computed(() =>
  props.messages.flatMap((m) =>
    imagesOf(m).map((part) => ({ part, caption: contentToText(m.parts || []) }))),
);

const lightbox = ref(null); // { index } into allDialogImages
const currentFrame = computed(() =>
  lightbox.value ? allDialogImages.value[lightbox.value.index] ?? null : null);

const openLightbox = (msg, localIndex) => {
  const parts = imagesOf(msg);
  if (!parts.length) return;
  const target = parts[Math.min(localIndex, parts.length - 1)];
  const globalIndex = allDialogImages.value.findIndex((it) => it.part === target);
  if (globalIndex < 0) return;
  lightbox.value = { index: globalIndex };
  // The carousel asks for whatever frame it shows: one that never arrived
  // (or failed) is fetched now instead of staying a blur.
  emit('showImage', target);
};
const closeLightbox = () => { lightbox.value = null; };
const jumpLightbox = (index) => {
  if (!lightbox.value) return;
  lightbox.value.index = index;
  emit('showImage', allDialogImages.value[index].part);
};

const lightboxFrames = computed(() =>
  allDialogImages.value.map(({ part, caption }) => {
    const state = props.images[fileKey(part)];
    return {
      key: fileKey(part),
      src: state?.url || '',
      placeholder: thumbDataUrl(part),
      alt: part.name,
      caption,
      error: refusedFile(part) ? 'This image could not be verified' : '',
      progress: state?.status === 'downloading' ? `${state.done} / ${state.total} chunks` : '',
    };
  }));

// ---------- profile-photo messages (pq_avatars) ----------

// A verified photo-only message updates the header but has no visible chat row.
const isPhotoOnly = (msg) => {
  const parts = msg.parts || [];
  return !msg._deleted && msg._syncStatus !== 'error'
    && (msg._verify === 'verified' || msg._verify === 'waiting' || msg.isMine)
    && parts.length > 0 && parts.every((part) => isAvatarPart(part) || isControlPart(part));
};
const isControlOnly = (msg) => (msg.parts || []).length > 0 && msg.parts.every(isControlPart);
const visibleMessages = computed(() => props.messages.filter((msg) => !isPhotoOnly(msg) && !isControlOnly(msg)));

// Only a dialog takes files: a room mounts this window with no peer and no
// handler, and a file sent there would vanish.
const canSendFiles = computed(() => !!props.peerHash && props.capabilities.attachments && props.capabilities.write);

// Everything picked, dropped or pasted at once travels as ONE composed
// message, captioned by whatever sits in the input (board screen 02: the
// caption is typed in the same field).
const sendFiles = (files) => {
  if (!files.length) return;
  emit('sendFile', files, newMessage.value.trim());
  newMessage.value = '';
  dropDraft();
};

const fileInput = ref(null);
const onFilePicked = (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  sendFiles(files);
};

// ---------- drag and drop, paste (desktop) ----------

// dragenter/dragleave fire for every child crossed: the overlay shows while
// the count is above zero.
const dragDepth = ref(0);
const dropActive = computed(() => dragDepth.value > 0);
const dropNotice = ref('');
let noticeTimer = null;

// A drag that started in the page — a picture in a message, which Chrome
// drags as a file — is not a file from outside, and dropping it back must
// not send it.
let dragFromPage = false;
const onPageDragStart = () => { dragFromPage = true; };
const onPageDragEnd = () => { dragFromPage = false; };

/** A drag of files from outside. Text, links and the upload queue carry no 'Files'. */
const carriesFiles = (e) => !dragFromPage && Array.from(e.dataTransfer?.types || []).includes('Files');

const showDropNotice = (text) => {
  dropNotice.value = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => (dropNotice.value = ''), 5000);
};

const onDragEnter = (e) => {
  if (!carriesFiles(e) || !canSendFiles.value) return;
  e.preventDefault();
  dragDepth.value++;
};

// Cancelling dragover is what makes this a drop target; anywhere else the
// app-wide guard (fileDropGuard.ts) keeps the browser from opening the file.
const onDragOver = (e) => {
  if (!carriesFiles(e) || !canSendFiles.value) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
};

const onDragLeave = () => {
  if (dragDepth.value) dragDepth.value--;
};

const onDrop = (e) => {
  if (!carriesFiles(e) || !canSendFiles.value) return;
  e.preventDefault();
  dragDepth.value = 0;
  // A folder arrives as a File with no content; it is named and left out
  // rather than sent empty or lost without a word.
  const folders = [];
  const files = [];
  // The items list also holds the drag's text entries; only file items line up with files.
  const items = Array.from(e.dataTransfer.items || []).filter((it) => it.kind === 'file');
  Array.from(e.dataTransfer.files || []).forEach((file, i) => {
    if (items[i]?.webkitGetAsEntry?.()?.isDirectory) folders.push(file.name);
    else files.push(file);
  });
  if (folders.length) showDropNotice(`Folders can't be sent — drop the files inside: ${folders.join(', ')}`);
  sendFiles(files);
};

// A screenshot pasted into the input sends like a dropped file; pasted text
// stays text — including a copy from Word or Excel, which carries a picture
// of the selection beside the text.
const onPaste = (e) => {
  const files = Array.from(e.clipboardData?.files || []);
  const isText = Array.from(e.clipboardData?.types || []).includes('text/plain');
  if (!files.length || isText || !canSendFiles.value) return;
  e.preventDefault();
  sendFiles(files);
};

onBeforeUnmount(() => clearTimeout(noticeTimer));

// 1:1 dialog: the only two authors are me and the peer the window shows.
const quoteAuthorName = (hash) => (hash === props.myHash ? 'Me' : props.title);

const quotePreview = (q) => contentToText(q.snapshot) || '…';

const findOriginal = (q) => props.messages.find((m) => m.id === q.messageId);
const quoteOriginalPresent = (q) => !!findOriginal(q);
const quoteOriginalDeleted = (q) => !!findOriginal(q)?._deleted;

// §1.2, reference and jump: scroll to the original, highlight for 1.5s.
const jumpToMessage = (messageId) => {
  const el = messagesContainer.value?.querySelector(`[data-msg-id="${messageId}"]`);
  if (!el) return; // original not synced yet — the note under the quote says so
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('msg-jump-highlight');
  setTimeout(() => el.classList.remove('msg-jump-highlight'), 1500);
};

// The checkpoint diff modal lives on the page but jumps land here.
defineExpose({ jumpToMessage });

const handleReactionClick = (messageId, emoji) => {
  emit('toggleReaction', messageId, emoji);
};

const clampContextMenuPosition = () => {
  if (!contextMenu.value || !contextMenuRef.value) return;
  const rect = contextMenuRef.value.getBoundingClientRect();
  const edgePadding = 16;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const x = Math.max(edgePadding, Math.min(contextMenu.value.x, vw - rect.width - edgePadding));
  const y = Math.max(edgePadding, Math.min(contextMenu.value.y, vh - rect.height - edgePadding));
  if (x !== contextMenu.value.x || y !== contextMenu.value.y) {
    contextMenu.value = { ...contextMenu.value, x, y };
  }
};

const openContextMenu = async (event, msg) => {
  // The message being edited keeps the browser's own menu: spelling, paste, select all.
  if (editingMessageId.value === msg.id) return;
  event.preventDefault();
  contextMenu.value = { msgId: msg.id, x: event.clientX, y: event.clientY };
  await nextTick();
  clampContextMenuPosition();
};

const closeContextMenu = () => {
  contextMenu.value = null;
};

// Touch browsers don't fire contextmenu on a long press (iOS never does), so
// the press itself is the gesture: half a second of a steady finger opens
// the menu at the touch point; any movement or release first cancels — a
// scroll must never pop a menu.
let longPressTimer = null;
const startLongPress = (event, msg) => {
  cancelLongPress();
  // In the edit box a steady finger places the caret or selects.
  if (editingMessageId.value === msg.id) return;
  const touch = event.touches?.[0];
  if (!touch) return;
  const at = { clientX: touch.clientX, clientY: touch.clientY };
  longPressTimer = setTimeout(async () => {
    longPressTimer = null;
    contextMenu.value = { msgId: msg.id, x: at.clientX, y: at.clientY };
    await nextTick();
    clampContextMenuPosition();
  }, 500);
};
const cancelLongPress = () => {
  if (longPressTimer) {
    clearTimeout(longPressTimer);
    longPressTimer = null;
  }
};

const handleDocumentClick = (event) => {
  if (event.button !== 0) return;
  closeContextMenu();
};

// Only the recipient acknowledges, only once, and only for a revision that
// actually exists on the server. Confirming is a deliberate act the user can
// never take back, so it lives behind an explicit menu item rather than being
// emitted when the message scrolls into view.
const canAcknowledge = computed(() => {
  const m = contextMenuMsg.value;
  return props.capabilities.receipts && !!m && !m.isMine && !m._optimistic && !m._acknowledgedByMe && !m._acknowledgePending;
});

const acknowledgeFromContext = () => {
  const msgId = contextMenu.value?.msgId;
  closeContextMenu();
  if (msgId) emit('acknowledgeMessage', msgId);
};

const selectEmojiFromContext = (emoji) => {
  if (!contextMenu.value) return;
  emit('toggleReaction', contextMenu.value.msgId, emoji);
  closeContextMenu();
};

const copyMessageText = async () => {
  if (!contextMenu.value) return;
  const msg = props.messages.find((m) => m.id === contextMenu.value.msgId);
  if (msg && msg.text && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(msg.text);
    } catch (e) {
      console.error('Copy failed:', e);
    }
  }
  closeContextMenu();
};

const startEdit = (msg) => {
  editingMessageId.value = msg.id;
  editingText.value = msg.text;
  closeContextMenu();
};

/** Grows the edit box with its text; the CSS caps it at half the screen, and it scrolls beyond that. */
const fitEditTextarea = (el) => {
  // Collapsing the box to measure it shortens the chat, and the browser clamps the chat's scroll: it is put back.
  const chat = messagesContainer.value;
  const top = chat?.scrollTop;
  // A scrollbar while measuring would narrow the text and overstate its height.
  el.style.overflowY = 'hidden';
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  el.style.overflowY = '';
  if (chat) chat.scrollTop = top;
};

// The edit box as it mounts: sized to its text and focused, with the caret after the text and in view.
// A hook on the element itself, so switching the edit between messages focuses the box that appeared.
const vEditBox = {
  mounted(el) {
    fitEditTextarea(el);
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    el.scrollTop = el.scrollHeight;
  },
};

const saveEdit = () => {
  if (!editingMessageId.value || !editingText.value.trim()) return;
  emit('editMessage', editingMessageId.value, editingText.value.trim());
  editingMessageId.value = null;
  editingText.value = '';
};

const cancelEdit = () => {
  editingMessageId.value = null;
  editingText.value = '';
};

const handleEscape = (e) => {
  if (e.key !== 'Escape') return;
  // The carousel is on top, so it takes the key first.
  if (lightbox.value) closeLightbox();
  else closeContextMenu();
};

const handleResize = () => {
  if (contextMenu.value) clampContextMenuPosition();
};

onMounted(() => {
  scrollToBottom();
  document.addEventListener('click', handleDocumentClick);
  document.addEventListener('keydown', handleEscape);
  window.addEventListener('resize', handleResize);
  window.addEventListener('beforeunload', flushDraftOnUnload);
  restoreDraft();
});

onBeforeUnmount(() => {
  document.removeEventListener('click', handleDocumentClick);
  document.removeEventListener('keydown', handleEscape);
  window.removeEventListener('resize', handleResize);
  window.removeEventListener('beforeunload', flushDraftOnUnload);
  flushDraft();
});

const scrollToBottom = async () => {
  await nextTick();
  if (messagesContainer.value) {
    messagesContainer.value.scrollTop = messagesContainer.value.scrollHeight;
  }
};

watch(() => props.messages, () => {
  // A message arriving while one is edited does not carry the edit box out of view.
  if (editingMessageId.value) return;
  scrollToBottom();
}, { deep: true });
</script>

<style lang="scss" scoped>
@import '@/scss/variables.scss';
@import '@/scss/breakpoints.scss';

.chat-window {
  background: transparent;
  position: relative;
}

/* ---------- drag and drop ---------- */
.drop-overlay {
  position: absolute; inset: 8px; z-index: 20;
  display: flex; align-items: center; justify-content: center;
  border: 2px dashed #0d6efd; border-radius: 16px;
  background: rgba(255, 255, 255, .88);
  font-size: 15px; font-weight: 600; color: #0d6efd;
  /* the overlay must not swallow the drag events it is shown for */
  pointer-events: none;
}
.drop-notice { margin: 0 4px 6px; font-size: 12px; color: #a15c00; }
.note-tile i { width: 22px; height: 22px; }
.attach-btn ._icon_attach { width: 22px; height: 22px; background-color: currentColor; }

/* the header's "You" button: the identity the app acts as */
.acting-as-btn {
  display: inline-flex;
  flex: none;
  flex-direction: column;
  align-items: center;
  width: 44px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-text-secondary);
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  cursor: pointer;

  &._other { color: var(--color-accent-dark); }
  &:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; border-radius: var(--radius-xs); }
}

.acting-as-avatar,
.composer-avatar {
  display: inline-flex;
  flex: none;
  border-radius: 50%;
}

.acting-as-avatar { margin-bottom: 4px; }

/* A ring marks an identity that is not the main account. */
.acting-as-btn._other .acting-as-avatar,
.composer-avatar._other {
  box-shadow: 0 0 0 2px var(--color-bg), 0 0 0 4px var(--color-accent);
}

.composer-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.composer-icon-btn {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--color-text-secondary);
  cursor: pointer;

  &:hover { background: var(--color-surface); }
  &:focus-visible { outline: 2px solid var(--color-accent); outline-offset: -2px; }
}

.composer-field {
  display: flex;
  flex: 1;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  height: 44px;
  margin: 0;
  padding: 0 var(--space-4);
  border-radius: var(--radius-pill);
  background: var(--color-surface);
  cursor: text;

  &._identity { padding-left: 6px; }
  &:focus-within { box-shadow: inset 0 0 0 1px var(--color-accent) !important; }

  input {
    flex: 1;
    min-width: 0;
    border: 0;
    outline: 0;
    background: transparent;
    color: var(--color-text);
    font-family: inherit;
    font-size: var(--text-base);
  }
}

.composer-send {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: var(--color-accent);
  color: var(--color-text-on-dark);
  cursor: pointer;

  &:hover { background: var(--color-accent-dark); }
  &:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
}

.chat-header {
  background-color: #ffffff;
}

/* ---------- a person's dialog (identities design: dialogs) ---------- */
.peer-header {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--color-border);

  // Outside the contacts: the header sits on the surface, like the lists.
  &._stranger { background-color: var(--color-surface); }

  @include media-breakpoint-up(md) { padding: var(--space-3) var(--space-6); }

  :deep(.ui-back) { width: 44px; height: 44px; margin-left: 0; }
}

.peer-main {
  position: relative;
  display: flex;
  flex: 1;
  min-width: 0;
}

.peer-profile {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-text);
  text-align: left;
  font-family: inherit;
  cursor: pointer;

  &:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; border-radius: var(--radius-xs); }
}

.peer-avatar {
  display: inline-flex;
  flex: none;
  width: 40px;
  height: 40px;
  overflow: hidden;
  border-radius: 50%;

  img, :deep(svg) { width: 100%; height: 100%; object-fit: cover; }
}

.peer-names {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.peer-name-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: var(--text-base);
  line-height: var(--leading-base);
  font-weight: var(--weight-semibold);
}

.peer-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.peer-id {
  flex: none;
  font-size: var(--text-sm);
  line-height: var(--leading-sm);
  font-weight: var(--weight-regular);
  color: var(--color-text-muted);
}

.peer-met-icon { display: inline-flex; flex: none; color: var(--color-accent); }

.peer-status {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  color: var(--color-text-secondary);

  &._met { color: var(--color-accent); }
  &._chip-slot { height: 22px; }
}

// Over the profile button's status line: avatar 40px + gap 10px in.
.handshake-chip {
  position: absolute;
  left: 50px;
  bottom: 0;
  display: inline-flex;
  max-width: calc(100% - 50px);
  align-items: center;
  gap: var(--space-1);
  padding: 3px 6px 3px var(--space-2);
  border: 0;
  border-radius: var(--radius-xs);
  background: var(--color-danger-bg);
  color: var(--color-danger);
  font-family: inherit;
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  font-weight: var(--weight-medium);
  white-space: nowrap;
  cursor: pointer;

  &:focus-visible { outline: 2px solid var(--color-danger); outline-offset: 2px; }
}

.peer-add {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 6px;
  height: 36px;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-button);
  background: var(--color-bg);
  color: var(--color-text);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  cursor: pointer;

  &:disabled { opacity: 0.6; cursor: default; }
  &:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
}

.peer-header .checkpoint-btn { flex: none; padding: 0 var(--space-2); }

.chat-body._peer {
  display: flex;
  flex-direction: column;
  background: linear-gradient(120deg, #2b1f4f 0%, #55295c 55%, #793a4e 100%);

  .chat-spacer { flex: 1 0 0; }

  // Not confirmed in person: a muted, striped backdrop under the notice.
  &._contact,
  &._stranger {
    background:
      repeating-linear-gradient(135deg, rgba(255, 255, 255, 0.05) 0px, rgba(255, 255, 255, 0.05) 14px, rgba(255, 255, 255, 0) 14px, rgba(255, 255, 255, 0) 28px),
      linear-gradient(120deg, #352f48 0%, #4f3f58 55%, #634a54 100%);
  }
}

.handshake-notice {
  width: fit-content;
  max-width: 100%;
  margin: 0 auto var(--space-2);
  padding: 6px var(--space-3);
  border-radius: var(--radius-pill);
  background: rgba(255, 255, 255, 0.85);
  color: var(--color-text-secondary);
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  text-align: center;
}

.message-bubble {
  position: relative;
  max-width: 75%;
  min-width: 150px;
}

.message-mine {
  background-color: #F7E0F7;
  /* Purple-ish from old design */
  color: #000;
  border-bottom-right-radius: 0 !important;
}

.message-peer {
  background-color: #FFFFFF;
  color: #000;
  border-bottom-left-radius: 0 !important;
}

.message-text {
  font-size: 0.95rem;
  line-height: 1.4;
  white-space: pre-wrap;
}

/* Editing keeps the bubble at its widest, so a long text is not squeezed into a column. */
.message-editing {
  width: 100%;

  /* The phone layout (below md, as $breakpoint.lt('md')) edits across the whole width. */
  @include media-breakpoint-down(md) {
    max-width: none;
  }
}

.message-edit textarea {
  resize: none;
  font-size: 0.95rem;
  line-height: 1.4;
  max-height: 50vh;
  /* the visible height, where the on-screen keyboard takes part of the screen */
  max-height: 50dvh;
}

.message-time {
  font-size: 10px;
}

.sync-status {
  display: inline-block;
  margin-left: 4px;
  font-size: 10px;
  line-height: 1;

  &.pending {
    opacity: 0.5;
  }

  &.synced {
    opacity: 1;
  }

  &.error {
    color: #dc3545;
    font-weight: bold;
  }

  &.acknowledged {
    opacity: 1;
    font-size: 11px;
  }
}

.message-pending {
  opacity: 0.75;
}

.reactions-container {
  position: relative;
}

.reaction-badge {
  background: rgba(255, 255, 255, 0.7);
  border: 1px solid rgba(0, 0, 0, 0.08);
  font-size: 0.75rem;
  line-height: 1.4;
  cursor: pointer;
  transition: all 0.15s ease;

  &:hover {
    background: rgba(255, 255, 255, 0.95);
    transform: scale(1.05);
  }

  &.reaction-mine {
    background: #cce5ff;
    border-color: #99c2ff;
  }

  &.reaction-pending {
    opacity: 0.65;
  }

  // A failed sync must not look like an in-flight one
  &.reaction-error {
    opacity: 0.85;
    border-color: #dc3545;
    border-style: dashed;
  }
}

.reaction-emoji {
  font-size: 0.9rem;
}

.reaction-count {
  font-size: 0.7rem;
  font-weight: 600;
  color: #555;
}

.context-menu {
  position: fixed;
  z-index: 9999;
  background: #ffffff;
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: 0.5rem;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.2);
  padding: 0.4rem;
  min-width: fit-content;
  user-select: none;
}

.context-menu-reactions {
  display: grid;
  grid-template-columns: repeat(8, 1fr);
  gap: 0.15rem;
  padding: 0.25rem;
}

.context-menu-emoji {
  background: transparent;
  border: none;
  padding: 0.3rem;
  font-size: 1.2rem;
  line-height: 1;
  cursor: pointer;
  border-radius: 0.3rem;
  transition: all 0.1s ease;

  &:hover {
    background: rgba(0, 0, 0, 0.06);
    transform: scale(1.3);
  }
}

.context-menu-divider {
  height: 1px;
  background: rgba(0, 0, 0, 0.08);
  margin: 0.3rem 0;
}

.context-menu-action {
  display: flex;
  align-items: center;
  width: 100%;
  padding: 0.5rem 0.75rem;
  background: transparent;
  border: none;
  border-radius: 0.3rem;
  font-size: 0.9rem;
  color: #333;
  cursor: pointer;
  text-align: left;
  transition: background 0.1s ease;

  &:hover {
    background: rgba(0, 0, 0, 0.06);
  }
}

.chat-footer {
  padding: var(--space-2) var(--space-3) calc(var(--space-3) + env(safe-area-inset-bottom));
  background-color: #ffffff;

  @include media-breakpoint-up(md) { padding: var(--space-3) var(--space-6); }
}

/* Custom scrollbar for better appearance */
.chat-body::-webkit-scrollbar {
  width: 6px;
}

.chat-body::-webkit-scrollbar-track {
  background: transparent;
}

.chat-body::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.2);
  border-radius: 3px;
}


/* ---------- design board: quotes (§1.2) ---------- */
.msg-quote {
  display: flex;
  gap: 8px;
  background: rgba(36, 24, 36, .06);
  border-radius: 9px;
  padding: 6px 8px;
  margin-bottom: 6px;
  cursor: pointer;
}
.msg-quote-bar {
  width: 3px;
  border-radius: 999px;
  background: #8e2b77;
  flex-shrink: 0;
}
.msg-quote-body { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.msg-quote-author { font-size: 11px; line-height: 1.3; font-weight: 600; color: #8e2b77; }
.msg-quote-text {
  font-size: 12px;
  line-height: 1.35;
  color: #4a4750;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
/* original deleted: the quote turns historical — struck through, muted */
.msg-quote._historic .msg-quote-text { color: #8f889b; text-decoration: line-through; opacity: .9; }
.msg-quote-note { display: flex; align-items: center; gap: 5px; margin-top: 2px; font-size: 10px; line-height: 1.3; color: #9a9c9d; }
.msg-quote-nested-note { margin-top: 3px; font-size: 10px; line-height: 1.3; font-weight: 500; color: #8e2b77; cursor: pointer; }
/* each level: a thinner, lighter bar and a step-smaller font (board card 4) */
.msg-quote-level { display: flex; gap: 7px; margin-top: 5px; cursor: pointer; }
.msg-quote-level-bar { flex-shrink: 0; border-radius: 999px; }
.msg-quote-level._d2 .msg-quote-level-bar { width: 2px; background: rgba(142, 43, 119, .55); }
.msg-quote-level._d2 .msg-quote-text { font-size: 11px; }
.msg-quote-level._d2 .msg-quote-author { font-size: 10px; }
.msg-quote-level._d3 .msg-quote-level-bar { width: 2px; background: rgba(142, 43, 119, .3); }
.msg-quote-level._d3 .msg-quote-text { font-size: 10px; }
.msg-quote-level._d3 .msg-quote-author { font-size: 9px; }
.msg-quote-dot { width: 5px; height: 5px; border-radius: 50%; background: #c2c2c6; }

.reply-preview { background: rgba(36, 24, 36, .06); border-radius: 9px; }

/* §1.2 jump: outline + halo for 1.5s on the original bubble */
.msg-jump-highlight { outline: 1.5px solid #8e2b77; box-shadow: 0 0 0 4px rgba(142, 43, 119, .22) !important; }

/* ---------- design board: send states (§4.3) ---------- */
.sync-status.local { color: #9a9c9d; }        /* ◌ stored locally */
.sync-status.delivered, .sync-status.tombstone { color: #2e7d32; } /* delivered, green per board */
.sync-status.delivered { letter-spacing: -2px; }  /* tightens the ✓✓ pair */
.sync-status.pending { opacity: .45; }         /* pale ✓ in flight */
/* rejected outright: red frame on the bubble itself, not just the glyph */
.message-error { border: 1.5px solid #dc3545; }
.msg-edited { margin-left: 4px; font-size: 10px; color: #8e2b77; cursor: default; }

/* ---------- §4.2: admitted but causally unplaced ---------- */
.message-unplaced { opacity: .72; }
.msg-unplaced-note { margin-top: 2px; font-size: 10px; line-height: 1.3; color: #9a9c9d; }
.msg-checkpoint {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  border: 1px dashed var(--color-accent);
  background: rgba(142, 43, 119, .06);
  color: var(--color-accent);
  border-radius: 10px;
  font-size: 12px;
  padding: 4px 10px;
  margin: 2px 0;

  i { flex-shrink: 0; width: 14px; height: 14px; background-color: currentColor; }
}
/* the header's "sign a checkpoint" pill */
.checkpoint-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  min-height: 32px;
  padding: 0 var(--space-3);
  border: none;
  border-radius: var(--radius-pill);
  background: var(--color-surface);
  color: var(--color-text);
  font-size: var(--text-sm);
  line-height: var(--leading-sm);
  font-weight: var(--weight-medium);
  cursor: pointer;

  i { width: 16px; height: 16px; background-color: currentColor; }
  &:hover { background: var(--color-border); }
  &:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
  &:disabled { opacity: .4; pointer-events: none; }
}

.context-menu-danger { color: #dc3545; }

/* ---------- §1.5 / §2.1 files ---------- */
.msg-file { display: flex; align-items: center; gap: 8px; background: rgba(36, 24, 36, .06); border-radius: 9px; padding: 6px 8px; margin-bottom: 6px; }
.msg-file-icon { font-size: 18px; flex-shrink: 0; }
.msg-file-body { min-width: 0; flex-grow: 1; cursor: pointer; }
.msg-file-body:focus-visible { outline: 2px solid #8e2b77; outline-offset: 2px; border-radius: 3px; }
.msg-file-name { font-size: 12px; font-weight: 600; color: #241824; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.msg-file-meta { font-size: 10px; color: #6b6875; }
.msg-file-state-marker { display: inline-flex; align-items: center; justify-content: center; vertical-align: middle; width: 14px; height: 14px; margin-left: 4px; border-radius: 50%; background: rgba(23, 22, 26, .72); }
.msg-file-state-marker i { width: 10px; height: 10px; background-color: #fff; }
.msg-file-err { color: #dc3545; }
.msg-file-action { border: none; background: #241824; color: #fff; border-radius: 999px; width: 26px; height: 26px; font-size: 13px; line-height: 1; flex-shrink: 0; }
.msg-audio-toggle { display: inline-flex; align-items: center; justify-content: center; padding: 0; }
.msg-audio-icon { width: 14px; height: 14px; fill: currentColor; display: block; }
.msg-audio-player { display: flex; align-items: center; gap: 8px; width: 260px; max-width: 100%; margin-top: 6px; }
.msg-audio-seek { flex: 1; min-width: 0; height: 24px; accent-color: #8e2b77; cursor: pointer; }
.msg-audio-time { font-size: 12px; color: #6c5a6c; font-variant-numeric: tabular-nums; white-space: nowrap; }
.msg-audio-note { font-size: 12px; color: #6c5a6c; margin-top: 4px; }
.msg-file-spinner { width: 16px; height: 16px; border: 2px solid rgba(36,24,36,.2); border-top-color: #8e2b77; border-radius: 50%; flex-shrink: 0; animation: spin .8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

/* ---------- §1.3 images ---------- */
.msg-image {
  position: relative;
  border-radius: 10px;
  overflow: hidden;
  margin-bottom: 6px;
  /* board §1.3: media fills the bubble; without an intrinsic width the
     bubble collapses to its 150px minimum and previews shrink with it */
  width: 320px;
  max-width: 100%;
  max-height: 340px;
  background: rgba(36, 24, 36, .06);
  cursor: pointer;
}
.msg-image-blur,
.msg-image-full {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
/* the blur sits underneath and is simply covered when the real image loads */
.msg-image-blur { filter: blur(6px); transform: scale(1.06); }
.msg-image-full { animation: msg-image-in .18s ease-out; }
@keyframes msg-image-in { from { opacity: 0 } to { opacity: 1 } }
.msg-image-progress {
  position: absolute;
  left: 6px; right: 6px; bottom: 6px;
  margin: 0 auto;
  width: fit-content;
  background: rgba(0, 0, 0, .45);
  color: #fff;
  border-radius: 999px;
  padding: 2px 8px;
  font-size: 10px;
  line-height: 1.3;
}
.msg-image-progress._err { background: rgba(220, 53, 69, .85); }

/* ---------- §1.6 attachment grid ---------- */
.msg-gallery {
  display: grid;
  gap: 3px;
  margin-bottom: 6px;
  width: 320px;
  max-width: 100%;
}
.msg-gallery._n2 { grid-template-columns: 1fr 1fr; }
.msg-gallery._n3 { grid-template-columns: 2fr 1fr; grid-template-rows: 1fr 1fr; }
.msg-gallery._n4 { grid-template-columns: 1fr 1fr; }
.msg-gallery-cell {
  position: relative;
  aspect-ratio: 1;
  overflow: hidden;
  background: rgba(36, 24, 36, .06);
  cursor: pointer;
  border-radius: 3px;
}
/* outer corners inherit the bubble's radius, inner ones stay tight */
.msg-gallery._n2 .msg-gallery-cell:nth-child(1) { border-radius: 9px 3px 3px 9px; }
.msg-gallery._n2 .msg-gallery-cell:nth-child(2) { border-radius: 3px 9px 9px 3px; }
.msg-gallery._n3 .msg-gallery-cell:nth-child(1) { grid-row: span 2; aspect-ratio: auto; border-radius: 9px 3px 3px 9px; }
.msg-gallery._n3 .msg-gallery-cell:nth-child(2) { border-radius: 3px 9px 3px 3px; }
.msg-gallery._n3 .msg-gallery-cell:nth-child(3) { border-radius: 3px 3px 9px 3px; }
.msg-gallery._n4 .msg-gallery-cell:nth-child(1) { border-radius: 9px 3px 3px 3px; }
.msg-gallery._n4 .msg-gallery-cell:nth-child(2) { border-radius: 3px 9px 3px 3px; }
.msg-gallery._n4 .msg-gallery-cell:nth-child(3) { border-radius: 3px 3px 3px 9px; }
.msg-gallery._n4 .msg-gallery-cell:nth-child(4) { border-radius: 3px 3px 9px 3px; }
.msg-gallery-more {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, .42);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 16px;
  font-weight: 600;
  color: #fff;
}

/* ---------- §2.4 availability ---------- */
.msg-availability { margin: -2px 0 6px; display: flex; flex-direction: column; gap: 6px; }
.msg-chunks { display: flex; gap: 3px; }
.msg-chunk { flex: 1; height: 6px; border-radius: 2px; background: #e6e6ea; }
.msg-chunk._have { background: #8e2b77; }
.msg-availability-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
/* deliberately neutral: partial availability is progress, not failure */
.msg-availability-note { font-size: 11px; line-height: 1.3; color: #7a7a7a; }
.msg-availability-btn {
  border: 1px solid #8e2b77;
  background: #fff;
  color: #8e2b77;
  border-radius: 999px;
  padding: 4px 10px;
  font-size: 11px;
  line-height: 1.2;
  white-space: nowrap;
}

/* ---------- §1.4 video ---------- */
.msg-video { margin-bottom: 6px; }
.msg-video-frame {
  position: relative;
  border-radius: 10px;
  overflow: hidden;
  background: #2d2450;
  width: 320px;
  max-width: 100%;
  max-height: 340px;
}
.msg-video-el { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; background: #000; }
.msg-video-frame[role="button"] { cursor: pointer; }
.msg-video-play {
  position: absolute;
  inset: 0;
  margin: auto;
  width: 48px; height: 48px;
  border-radius: 50%;
  background: rgba(255, 255, 255, .92);
  display: flex;
  align-items: center;
  justify-content: center;
  padding-left: 3px;
}
.msg-video-triangle {
  width: 0; height: 0;
  border-left: 14px solid #241824;
  border-top: 9px solid transparent;
  border-bottom: 9px solid transparent;
}
.msg-video-spinner {
  width: 22px; height: 22px;
  border: 2.6px solid rgba(36, 24, 36, .25);
  border-top-color: #241824;
  border-radius: 50%;
  animation: spin 1s linear infinite;
}
.msg-video-load {
  height: 4px;
  border-radius: 999px;
  background: #e6e6ea;
  overflow: hidden;
  margin-top: 5px;
}
.msg-video-load-fill { height: 100%; background: #8e2b77; transition: width .3s ease; }
.msg-media-state {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: rgba(23, 22, 26, .72);
  flex-shrink: 0;

  i { width: 16px; height: 16px; background-color: #fff; }
}
.msg-media-state {
  position: absolute;
  top: 6px;
  right: 6px;
  z-index: 1;
}
.msg-video-duration {
  position: absolute;
  right: 6px;
  bottom: 6px;
  padding: 1px 6px;
  border-radius: 8px;
  background: rgba(23, 22, 26, .72);
  color: #fff;
  font-size: 11px;
  line-height: 16px;
  pointer-events: none;
}
</style>
