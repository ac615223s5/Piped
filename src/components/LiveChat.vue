<template>
    <div class="mb-4 w-full flex flex-col border border-gray-500/50 rounded-lg">
        <div class="flex items-center gap-2 p-2">
            <strong class="flex-auto" v-text="$t(replay ? 'video.live_chat_replay' : 'video.live_chat')" />
            <select v-if="shown" v-model="filter" class="select" :aria-label="$t('video.live_chat')" @change="restart">
                <option v-t="'video.live_chat_top'" value="top" />
                <option v-t="'video.live_chat_all'" value="all" />
            </select>
            <button v-t="`actions.${shown ? 'hide_chat' : 'show_chat'}`" class="btn" @click="toggle" />
        </div>
        <div v-if="shown" class="relative">
            <div ref="list" class="live-chat-list" @scroll="onScroll">
                <p v-if="loading" v-t="'video.live_chat_loading'" class="text-center" />
                <p v-else-if="failed" v-t="'video.live_chat_failed'" class="text-center" />
                <p v-else-if="visibleMessages.length === 0" v-t="'video.live_chat_empty'" class="text-center" />
                <div
                    v-for="message in visibleMessages"
                    :key="message.id"
                    class="live-chat-message"
                    :class="{ 'live-chat-highlight': message.type !== 'text' }"
                    :style="message.color && { backgroundColor: message.color, color: message.textColor }"
                >
                    <img
                        v-if="message.authorAvatar"
                        loading="lazy"
                        class="h-6 w-6 shrink-0 rounded-full"
                        :src="message.authorAvatar"
                        alt=""
                    />
                    <div class="min-w-0">
                        <span
                            v-if="replay"
                            class="mr-1 text-xs opacity-70"
                            v-text="timeFormat(message.offset / 1000)"
                        />
                        <component
                            :is="message.authorId ? 'router-link' : 'span'"
                            :to="message.authorId && `/channel/${message.authorId}`"
                            class="mr-1 font-bold"
                            :class="{
                                'text-yellow-600': message.owner,
                                'text-blue-500': message.moderator,
                                'text-green-600': message.member && !message.owner && !message.moderator,
                            }"
                            >{{ message.author }}</component
                        >
                        <i v-if="message.verified" class="i-fa6-solid:check mr-1 inline-block" />
                        <img
                            v-if="message.memberBadge"
                            class="mr-1 inline h-4 w-4"
                            :src="message.memberBadge"
                            alt=""
                            loading="lazy"
                        />
                        <strong v-if="message.amount" class="mr-1" v-text="message.amount" />
                        <em v-if="message.header" class="mr-1" v-text="message.header" />
                        <template v-for="(part, index) in message.content" :key="index">
                            <img
                                v-if="part.image"
                                class="inline h-6 w-6"
                                :src="part.image"
                                :alt="part.text"
                                :title="part.text"
                                loading="lazy"
                            />
                            <a
                                v-else-if="isWebUrl(part.url)"
                                class="underline"
                                :href="part.url"
                                target="_blank"
                                rel="noopener noreferrer"
                                >{{ part.text }}</a
                            >
                            <template v-else>{{ part.text }}</template>
                        </template>
                        <img v-if="message.sticker" class="h-16" :src="message.sticker" alt="" loading="lazy" />
                    </div>
                </div>
            </div>
            <button
                v-if="!following"
                class="btn absolute bottom-2 left-1/2 -translate-x-1/2"
                :aria-label="$t('video.live_chat_newest')"
                :title="$t('video.live_chat_newest')"
                @click="follow"
            >
                <i class="i-fa6-solid:chevron-down" />
            </button>
        </div>
    </div>
</template>

<script>
const MAX_VISIBLE = 200;
const MAX_BUFFERED = 3000;
const POLL_INTERVAL = 4000;
const RETRY_INTERVAL = 10000;
// how long before running out of messages the next ones of a replay are requested, in ms
const REPLAY_AHEAD = 30000;

export default {
    props: {
        videoId: { type: String, required: true },
        replay: Boolean,
        // position in the video in seconds, replays are synchronized with it
        time: { type: Number, default: 0 },
    },
    data() {
        return {
            shown: this.getPreferenceBoolean("showLiveChat", true),
            filter: this.getPreferenceString("liveChatFilter", "top") === "all" ? "all" : "top",
            messages: [],
            loading: false,
            failed: false,
            following: true,
        };
    },
    computed: {
        visibleMessages() {
            if (!this.replay) return this.messages.slice(-MAX_VISIBLE);
            const position = this.time * 1000;
            let end = this.messages.length;
            while (end > 0 && this.messages[end - 1].offset > position) end--;
            return this.messages.slice(Math.max(0, end - MAX_VISIBLE), end);
        },
    },
    watch: {
        time() {
            if (this.replay) this.syncReplay();
        },
        visibleMessages() {
            if (this.following) this.$nextTick(this.scrollToEnd);
        },
    },
    created() {
        // increased to discard the responses to requests from before a restart
        this.generation = 0;
    },
    mounted() {
        document.addEventListener("visibilitychange", this.onVisibilityChange);
        this.start();
    },
    activated() {
        this.start();
    },
    deactivated() {
        this.stop();
    },
    unmounted() {
        document.removeEventListener("visibilitychange", this.onVisibilityChange);
        this.stop();
    },
    methods: {
        start() {
            if (this.running || !this.shown || document.hidden) return;
            this.running = true;
            if (this.replay) this.loadReplay();
            else this.poll();
        },
        stop() {
            this.running = false;
            this.generation++;
            this.requesting = false;
            clearTimeout(this.timer);
        },
        restart() {
            this.setPreference("liveChatFilter", this.filter, true);
            this.stop();
            this.reset();
            this.start();
        },
        reset() {
            this.messages = [];
            this.continuation = null;
            this.seekContinuation = null;
            this.following = true;
        },
        toggle() {
            this.shown = !this.shown;
            this.setPreference("showLiveChat", this.shown, true);
            this.stop();
            this.reset();
            this.start();
        },
        onVisibilityChange() {
            // the replay only advances together with the video, which can keep playing in the background
            if (this.replay && this.running) return;
            if (document.hidden) this.stop();
            else this.start();
        },
        async request(continuation) {
            const params = {};
            if (continuation) params.continuation = continuation;
            else if (this.filter === "all") params.all = true;
            if (this.replay) {
                params.replay = true;
                params.offset = Math.max(0, Math.floor(this.time * 1000));
            }
            const json = await this.fetchJson(`${this.apiUrl()}/livechat/${this.videoId}`, params);
            if (json.error) throw new Error(json.message ?? json.error);
            return json;
        },
        addMessages(json) {
            const known = new Set(this.messages.map(message => message.id));
            const added = json.messages.filter(message => !known.has(message.id) && known.add(message.id));
            let messages = [...this.messages, ...added];
            if (json.removedIds.length > 0 || json.removedAuthors.length > 0)
                messages = messages.filter(
                    message => !json.removedIds.includes(message.id) && !json.removedAuthors.includes(message.authorId),
                );
            this.messages = messages.slice(-(this.replay ? MAX_BUFFERED : MAX_VISIBLE));
        },
        async poll() {
            const generation = this.generation;
            let delay = POLL_INTERVAL;
            if (this.messages.length === 0) this.loading = true;
            try {
                const json = await this.request(this.continuation);
                if (generation !== this.generation) return;
                this.addMessages(json);
                this.failed = false;
                this.continuation = json.continuation;
                // the token expired or the chat ended, so check from the start after a while
                if (!json.continuation) delay = RETRY_INTERVAL;
            } catch (e) {
                if (generation !== this.generation) return;
                console.error(e);
                this.continuation = null;
                this.failed = this.messages.length === 0;
                delay = RETRY_INTERVAL;
            }
            this.loading = false;
            this.timer = setTimeout(() => this.poll(), delay);
        },
        // loads the messages around the current position
        async loadReplay() {
            const generation = ++this.generation;
            const position = this.time * 1000;
            this.lastPosition = position;
            this.nextRequest = Date.now() + POLL_INTERVAL;
            this.requesting = true;
            this.loading = true;
            this.failed = false;
            this.messages = [];
            this.following = true;
            try {
                const json = await this.request(this.seekContinuation);
                if (generation !== this.generation) return;
                this.addMessages(json);
                this.setReplayPosition(json, position);
                this.replayStart = Math.min(position, this.messages[0]?.offset ?? position);
            } catch (e) {
                if (generation !== this.generation) return;
                console.error(e);
                this.failed = true;
                this.seekContinuation = null;
                this.nextRequest = Date.now() + RETRY_INTERVAL;
            }
            this.loading = false;
            this.requesting = false;
        },
        async loadMoreReplay() {
            const generation = this.generation;
            this.requesting = true;
            this.nextRequest = Date.now() + POLL_INTERVAL;
            try {
                const json = await this.request(this.continuation);
                if (generation !== this.generation) return;
                this.addMessages(json);
                this.setReplayPosition(json, this.replayEnd);
                // the oldest messages might have been dropped
                if (this.messages.length === MAX_BUFFERED) this.replayStart = this.messages[0].offset;
            } catch (e) {
                if (generation !== this.generation) return;
                console.error(e);
                this.nextRequest = Date.now() + RETRY_INTERVAL;
            }
            this.requesting = false;
        },
        setReplayPosition(json, position) {
            this.continuation = json.continuation;
            this.seekContinuation = json.seekContinuation ?? this.seekContinuation;
            this.replayEnd = json.continuation ? Math.max(position, this.messages.at(-1)?.offset ?? 0) : Infinity;
        },
        syncReplay() {
            if (!this.running) return;
            const position = this.time * 1000;
            const jumped = Math.abs(position - this.lastPosition) > 5000;
            this.lastPosition = position;
            const canRequest = Date.now() >= this.nextRequest;

            if (this.failed) {
                if (canRequest) this.loadReplay();
            } else if (this.loading) {
                // the position to load changed in the meantime
                if (jumped) this.loadReplay();
            } else if (position < this.replayStart || (jumped && position > this.replayEnd)) {
                this.loadReplay();
            } else if (!this.requesting && canRequest && position > this.replayEnd - REPLAY_AHEAD) {
                this.loadMoreReplay();
            }
        },
        onScroll() {
            const list = this.$refs.list;
            this.following = list.scrollHeight - list.scrollTop - list.clientHeight < 50;
        },
        scrollToEnd() {
            const list = this.$refs.list;
            if (list) list.scrollTop = list.scrollHeight;
        },
        follow() {
            this.following = true;
            this.scrollToEnd();
        },
        isWebUrl(url) {
            return /^https?:\/\//.test(url ?? "");
        },
    },
};
</script>

<style>
.live-chat-list {
    @apply h-120 lt-lg:h-80 overflow-y-auto overflow-x-hidden p-2 text-sm;
    overflow-wrap: anywhere;
}
.live-chat-message {
    @apply flex gap-2 rounded p-1;
}
.live-chat-highlight {
    @apply my-1 bg-gray-500/30 p-2;
}
</style>
