declare module '@omnisurge/omnidesign-host' {
 export function apply(ctx:import('@deepseek-ai/cordis').Context,config:{dataDir?:string},assets:{appHtmlPath:string}):Promise<void>;
}
