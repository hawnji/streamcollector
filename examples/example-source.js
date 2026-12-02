// Example source plugin for Stream Collector.
//
// To use: copy this file into the app's "sources" folder (in the app, press
// "Add more sources…" to open it), edit it, then restart the app.
//
// Only add services you are allowed to watch: official free channels, your
// own streams, or public broadcasters that publish their streams. Don't add
// anything that bypasses logins, paywalls or DRM.
module.exports = function createExampleSource(ctx) {
  return {
    id: 'example',            // unique, lowercase
    name: 'Example Source',   // shown in the sidebar
    homepage: 'https://example.com',

    // Return the list of channels. ctx gives you: deviceId, store.get/set, log.
    // Global fetch() is available for calling a public JSON guide.
    async listChannels() {
      return [
        {
          id: 'demo-1',
          name: 'Demo Channel',
          category: 'Demo',
          logo: null,
          nowPlaying: 'Test pattern',
          playable: true,                 // false = "Open in browser" only
          webUrl: 'https://example.com',  // where "Open in browser" goes
          streamUrl: 'https://example.com/live/master.m3u8',
        },
      ];
    },

    // Turn a channel into something playable: an HLS (.m3u8) URL, or a web
    // page to open in the browser.
    async resolveStream(channel) {
      return { type: 'hls', url: channel.streamUrl };
    },
  };
};
