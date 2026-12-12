type ClientContext = {
    slots: any;
    effect: (fn: () => () => void, label?: string) => void;
    /** Cordis 服务注入（真实宿主上存在；测试脚手架按需提供）。 */
    inject?: (names: string[], callback: (scope: any) => void) => void;
    /** 同步取服务（如 `sessions`）。 */
    get?: (name: string) => any;
};
export declare const inject: string[];
export declare function apply(ctx: ClientContext): void;
export {};
