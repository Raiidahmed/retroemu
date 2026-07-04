// Must be imported BEFORE anything that loads @kmamal/sdl.
//
// @kmamal/sdl calls SDL_InitSubSystem(SDL_INIT_VIDEO) when its native addon
// loads — even in terminal mode, where SDL is only used for audio + gamepad.
// On macOS that promotes the Node process to a foreground GUI app, which adds
// a Dock icon and steals focus from the terminal (repeatedly, as SDL processes
// events). SDL's MAC_BACKGROUND_APP hint makes it an "accessory" app instead:
// no Dock icon, no focus stealing. SDL reads this from the environment when the
// hint isn't set in C, so we set it here before the addon initializes.
//
// Respect an explicit override so power users can force foreground behavior
// (e.g. SDL_MAC_BACKGROUND_APP=0 for a front-and-center SDL game window).
if (process.platform === 'darwin' && process.env.SDL_MAC_BACKGROUND_APP === undefined) {
  process.env.SDL_MAC_BACKGROUND_APP = '1';
}
