// Playlist bookmarks and channel groups. Without an account (or if the instance doesn't support storing
// them) they're kept in the IndexedDB of the browser, otherwise the account is the source of truth.
//
// Entries that already existed in the browser are uploaded to the account once. The local copies are kept,
// and the entries handled that way are remembered, so that deleting them from the account is permanent.

let supportCheck = null;
let writeQueue = Promise.resolve();
let groupUpload = null;
let bookmarkUpload = null;

function promisify(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

// the database is opened asynchronously on startup, so it might not be available yet
async function getStore(name, mode) {
    for (let i = 0; i < 60 && !window.db; i++) await new Promise(resolve => setTimeout(resolve, 50));
    return window.db?.transaction(name, mode).objectStore(name);
}

async function getAllLocal(name) {
    const store = await getStore(name, "readonly");
    return store ? await promisify(store.getAll()) : [];
}

async function putLocal(name, value) {
    const store = await getStore(name, "readwrite");
    if (store) await promisify(store.put(value));
}

async function deleteLocal(name, key) {
    const store = await getStore(name, "readwrite");
    if (store) await promisify(store.delete(key));
}

async function getLocalChannelGroups() {
    const groups = await getAllLocal("channel_groups");
    return groups.map(group => ({ groupName: group.groupName, channels: JSON.parse(group.channels) }));
}

function putLocalChannelGroup(group) {
    return putLocal("channel_groups", { groupName: group.groupName, channels: JSON.stringify(group.channels) });
}

export default {
    methods: {
        async usesAccountSync() {
            if (!this.authenticated) return false;
            // the config is cached for a day, the parameter avoids getting one from before the instance was updated
            if (!supportCheck)
                supportCheck = this.fetchJson(this.authApiUrl() + "/config", { accountSync: 1 }).then(
                    config => config.accountSync === true,
                );
            try {
                return await supportCheck;
            } catch (e) {
                supportCheck = null;
                throw e;
            }
        },
        async accountRequest(path, body) {
            const headers = { Authorization: this.getAuthToken() };
            const options = body
                ? {
                      method: "POST",
                      headers: { ...headers, "Content-Type": "application/json" },
                      body: JSON.stringify(body),
                  }
                : { headers };
            const json = await this.fetchJson(this.authApiUrl() + path, null, options);
            if (json.error) throw new Error(json.message ?? json.error);
            return json;
        },
        // runs changes one after another, so that quick successive ones can't overtake each other
        queueAccountWrite(write) {
            const result = writeQueue.then(write);
            writeQueue = result.catch(() => {});
            return result.then(
                () => true,
                e => {
                    console.error(e);
                    alert(e.message);
                    return false;
                },
            );
        },

        uploadedKey(type) {
            return `uploaded_${type}` + this.hashCode(this.authApiUrl());
        },
        getUploaded(type) {
            return this.getPreferenceJSON(this.uploadedKey(type), []);
        },
        markUploaded(type, id) {
            const uploaded = this.getUploaded(type);
            if (!uploaded.includes(id)) this.setPreference(this.uploadedKey(type), JSON.stringify([...uploaded, id]));
        },

        async uploadLocalChannelGroups() {
            const localGroups = await getLocalChannelGroups();
            const uploaded = this.getUploaded("groups");
            const pending = localGroups.filter(group => !uploaded.includes(group.groupName));
            if (pending.length === 0) return;

            const remoteGroups = await this.accountRequest("/user/groups");
            for (const { groupName, channels } of pending) {
                const remoteChannels = remoteGroups.find(group => group.groupName === groupName)?.channels ?? [];
                const validChannels = channels.filter(channel => /^UC[\w-]{22}$/.test(channel));
                try {
                    await this.accountRequest("/user/groups/update", {
                        groupName,
                        channels: [...new Set([...remoteChannels, ...validChannels])],
                    });
                    this.markUploaded("groups", groupName);
                } catch (e) {
                    console.error(`Failed to upload the channel group ${groupName}`, e);
                }
            }
        },
        async getChannelGroups() {
            try {
                if (!(await this.usesAccountSync())) return await getLocalChannelGroups();
                if (!groupUpload) groupUpload = this.uploadLocalChannelGroups();
                await groupUpload.catch(e => console.error(e));
                await writeQueue;
                return await this.accountRequest("/user/groups");
            } catch (e) {
                console.error("Failed to load the channel groups", e);
                return [];
            }
        },
        createOrUpdateChannelGroup(group) {
            // copied, since the group could be changed again while waiting
            const { groupName, channels } = group;
            const copy = { groupName, channels: [...channels] };
            return this.queueAccountWrite(async () => {
                if (!(await this.usesAccountSync())) return putLocalChannelGroup(copy);
                await this.accountRequest("/user/groups/update", copy);
            });
        },
        deleteChannelGroup(groupName) {
            return this.queueAccountWrite(async () => {
                if (!(await this.usesAccountSync())) return deleteLocal("channel_groups", groupName);
                await this.accountRequest("/user/groups/delete", { groupName });
            });
        },
        renameChannelGroup(oldName, group) {
            const copy = { groupName: group.groupName, channels: [...group.channels] };
            // a single write, so that the old group is only deleted if the new one was stored
            return this.queueAccountWrite(async () => {
                if (!(await this.usesAccountSync())) {
                    await putLocalChannelGroup(copy);
                    return deleteLocal("channel_groups", oldName);
                }
                await this.accountRequest("/user/groups/update", copy);
                await this.accountRequest("/user/groups/delete", { groupName: oldName });
            });
        },

        async getPendingBookmarks() {
            const uploaded = this.getUploaded("bookmarks");
            const bookmarks = await getAllLocal("playlist_bookmarks");
            return bookmarks.filter(bookmark => !uploaded.includes(bookmark.playlistId));
        },
        async uploadLocalBookmarks() {
            for (const { playlistId } of await this.getPendingBookmarks()) {
                // shares the queue with other changes, as the bookmark could be removed in the meantime
                const upload = writeQueue.then(async () => {
                    if (this.getUploaded("bookmarks").includes(playlistId)) return;
                    await this.accountRequest("/user/bookmarks/create", { playlistId });
                    this.markUploaded("bookmarks", playlistId);
                });
                // stays visible as local bookmark and is tried again on the next visit
                writeQueue = upload.catch(e => console.error(`Failed to upload the bookmark ${playlistId}`, e));
                await writeQueue;
            }
        },
        async getPlaylistBookmarks() {
            try {
                if (!(await this.usesAccountSync())) return await getAllLocal("playlist_bookmarks");
                // read before the account, as entries could be uploaded in between
                const pending = await this.getPendingBookmarks();
                const bookmarks = (await this.accountRequest("/user/bookmarks")).map(bookmark => ({
                    ...bookmark,
                    thumbnail: bookmark.thumbnailUrl,
                }));
                // not awaited, because the instance has to look up each of the playlists
                if (!bookmarkUpload) bookmarkUpload = this.uploadLocalBookmarks().catch(e => console.error(e));
                const ids = bookmarks.map(bookmark => bookmark.playlistId);
                return [...bookmarks, ...pending.filter(bookmark => !ids.includes(bookmark.playlistId))];
            } catch (e) {
                console.error("Failed to load the playlist bookmarks", e);
                return [];
            }
        },
        createPlaylistBookmark(bookmark) {
            return this.queueAccountWrite(async () => {
                if (!(await this.usesAccountSync())) return putLocal("playlist_bookmarks", bookmark);
                await this.accountRequest("/user/bookmarks/create", { playlistId: bookmark.playlistId });
            });
        },
        deletePlaylistBookmark(playlistId) {
            return this.queueAccountWrite(async () => {
                if (!(await this.usesAccountSync())) return deleteLocal("playlist_bookmarks", playlistId);
                await this.accountRequest("/user/bookmarks/delete", { playlistId });
                this.markUploaded("bookmarks", playlistId);
            });
        },
    },
};
