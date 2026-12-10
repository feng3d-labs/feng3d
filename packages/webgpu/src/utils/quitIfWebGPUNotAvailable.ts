/**
 * 获取设备失败时如实报错；成功时**不挂任何监听**。
 *
 * 历史实现在这里给 `device.lost` / `device.onuncapturederror` 各挂了一个抛异常的回调，
 * 于是设备丢失后的每一个未捕获错误都会变成一个 uncaught 异常（`[pageerror]` 风暴），
 * 丢失事件本身也变成 unhandled rejection——这正是 issue #154 记录的错误风暴的一部分。
 *
 * 设备级监听现在由 `WebGPU.installDeviceListeners` 统一负责（未捕获错误记日志、
 * 丢失后自动重建），这里只保留「初始化拿不到设备」这一条失败路径，避免重复挂载。
 */
export function quitIfWebGPUNotAvailable(
    adapter: GPUAdapter | null,
    device: GPUDevice | null,
): asserts device
{
    if (!device)
    {
        quitIfAdapterNotAvailable(adapter);
        fail('Unable to get a device for an unknown reason');
    }
}

/** Shows an error dialog if getting an adapter wasn't successful. */
function quitIfAdapterNotAvailable(
    adapter: GPUAdapter | null,
): asserts adapter
{
    if (!('gpu' in navigator))
    {
        fail('navigator.gpu is not defined - WebGPU not available in this browser');
    }

    if (!adapter)
    {
        fail("requestAdapter returned null - this sample can't run on this system");
    }
}

/** Fail by showing a console error, and dialog box if possible. */
const fail = (() =>
{
    type ErrorOutput = { show(msg: string): void };

    function createErrorOutput()
    {
        if (typeof document === 'undefined')
        {
            // Not implemented in workers.
            return {
                show(msg: string)
                {
                    console.error(msg);
                },
            };
        }

        const dialogBox = document.createElement('dialog');

        dialogBox.close();
        document.body.append(dialogBox);

        const dialogText = document.createElement('pre');

        dialogText.style.whiteSpace = 'pre-wrap';
        dialogBox.append(dialogText);

        const closeBtn = document.createElement('button');

        closeBtn.textContent = 'OK';
        closeBtn.onclick = () => dialogBox.close();
        dialogBox.append(closeBtn);

        return {
            show(msg: string)
            {
                // Don't overwrite the dialog message while it's still open
                // (show the first error, not the most recent error).
                if (!dialogBox.open)
                {
                    if (msg.indexOf('allow_unsafe_apis') > -1)
                    {
                        msg += '\n\n使用到了您的浏览器不支持的特性，请更换您的浏览器试试。';
                    }

                    dialogText.textContent = msg;
                    dialogBox.showModal();
                }
            },
        };
    }

    let output: ErrorOutput | undefined;

    return (message: string) =>
    {
        if (!output) output = createErrorOutput();

        // output.show(message);
        throw new Error(message);
    };
})();
