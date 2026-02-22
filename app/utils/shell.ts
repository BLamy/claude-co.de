import type { WebContainer, WebContainerProcess } from '~/lib/webcontainer';
import type { ITerminal } from '~/types/terminal';

export async function newShellProcess(webcontainer: WebContainer, terminal: ITerminal, initialCommand?: string): Promise<WebContainerProcess> {
  // With almostnode, we spawn an interactive shell session.
  // Use 'sh' as the shell command since almostnode provides a POSIX shell (just-bash).
  const shellCommand = initialCommand || 'sh';

  const process = await webcontainer.spawn('sh', initialCommand ? ['-c', initialCommand] : [], {
    terminal: {
      cols: terminal.cols ?? 80,
      rows: terminal.rows ?? 15,
    },
  });

  const input = process.input.getWriter();
  const output = process.output;

  // Pipe process output to terminal
  output.pipeTo(
    new WritableStream({
      write(data) {
        terminal.write(data);
      },
    }),
  ).catch(() => {
    // Stream closed, ignore
  });

  // Pipe terminal input to process
  terminal.onData((data) => {
    input.write(data).catch(() => {
      // Process may have exited
    });
  });

  // Give the shell a moment to initialize, then signal ready
  await new Promise((resolve) => setTimeout(resolve, 100));

  return process;
}
