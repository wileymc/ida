import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./WorkspacePlaceholderPage.css";

const BOARD_SIZE = 18;
const BEST_SCORE_KEY = "ida:snake-best-score";

type GameStatus = "idle" | "running" | "paused" | "lost" | "won";

interface Cell {
  x: number;
  y: number;
}

const DIRECTIONS = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
} as const;

const INITIAL_SNAKE: Cell[] = [
  { x: 9, y: 9 },
  { x: 8, y: 9 },
  { x: 7, y: 9 },
];

function cellKey(cell: Cell): string {
  return `${cell.x}:${cell.y}`;
}

function isSameCell(first: Cell, second: Cell): boolean {
  return first.x === second.x && first.y === second.y;
}

function createFood(snake: Cell[]): Cell | null {
  const occupied = new Set(snake.map(cellKey));
  const available: Cell[] = [];

  for (let y = 0; y < BOARD_SIZE; y += 1) {
    for (let x = 0; x < BOARD_SIZE; x += 1) {
      const cell = { x, y };
      if (!occupied.has(cellKey(cell))) available.push(cell);
    }
  }

  if (available.length === 0) return null;
  return available[Math.floor(Math.random() * available.length)];
}

function readBestScore(): number {
  if (typeof window === "undefined") return 0;
  const stored = Number(window.localStorage.getItem(BEST_SCORE_KEY));
  return Number.isFinite(stored) && stored > 0 ? stored : 0;
}

export function WorkspacePlaceholderPage() {
  const [snake, setSnake] = useState<Cell[]>(INITIAL_SNAKE);
  const [food, setFood] = useState<Cell | null>(() => createFood(INITIAL_SNAKE));
  const [status, setStatus] = useState<GameStatus>("idle");
  const [bestScore, setBestScore] = useState(readBestScore);
  const directionRef = useRef<Cell>(DIRECTIONS.right);
  const queuedDirectionRef = useRef<Cell>(DIRECTIONS.right);

  const score = snake.length - INITIAL_SNAKE.length;
  const speed = Math.max(70, 150 - score * 3);

  const resetGame = useCallback((nextStatus: GameStatus = "running") => {
    const freshSnake = INITIAL_SNAKE.map((cell) => ({ ...cell }));
    directionRef.current = DIRECTIONS.right;
    queuedDirectionRef.current = DIRECTIONS.right;
    setSnake(freshSnake);
    setFood(createFood(freshSnake));
    setStatus(nextStatus);
  }, []);

  const toggleGame = useCallback(() => {
    if (status === "idle" || status === "lost" || status === "won") {
      resetGame("running");
      return;
    }
    setStatus((current) => (current === "running" ? "paused" : "running"));
  }, [resetGame, status]);

  const changeDirection = useCallback(
    (nextDirection: Cell) => {
      if (status === "lost" || status === "won") {
        resetGame("running");
        return;
      }

      const currentDirection = directionRef.current;
      const isOpposite =
        currentDirection.x + nextDirection.x === 0 &&
        currentDirection.y + nextDirection.y === 0;
      if (isOpposite) return;

      queuedDirectionRef.current = nextDirection;
      if (status === "idle") setStatus("running");
    },
    [resetGame, status],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const directionByKey: Record<string, Cell | undefined> = {
        ArrowUp: DIRECTIONS.up,
        w: DIRECTIONS.up,
        W: DIRECTIONS.up,
        ArrowDown: DIRECTIONS.down,
        s: DIRECTIONS.down,
        S: DIRECTIONS.down,
        ArrowLeft: DIRECTIONS.left,
        a: DIRECTIONS.left,
        A: DIRECTIONS.left,
        ArrowRight: DIRECTIONS.right,
        d: DIRECTIONS.right,
        D: DIRECTIONS.right,
      };
      const direction = directionByKey[event.key];

      if (direction) {
        event.preventDefault();
        changeDirection(direction);
      } else if (event.code === "Space") {
        event.preventDefault();
        toggleGame();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [changeDirection, toggleGame]);

  useEffect(() => {
    if (status !== "running") return;

    const timer = window.setInterval(() => {
      setSnake((currentSnake) => {
        const direction = queuedDirectionRef.current;
        directionRef.current = direction;
        const currentHead = currentSnake[0];
        const nextHead = {
          x: currentHead.x + direction.x,
          y: currentHead.y + direction.y,
        };
        const ateFood = food !== null && isSameCell(nextHead, food);
        const collisionBody = ateFood ? currentSnake : currentSnake.slice(0, -1);
        const hitWall =
          nextHead.x < 0 ||
          nextHead.x >= BOARD_SIZE ||
          nextHead.y < 0 ||
          nextHead.y >= BOARD_SIZE;
        const hitSelf = collisionBody.some((cell) => isSameCell(cell, nextHead));

        if (hitWall || hitSelf) {
          setStatus("lost");
          return currentSnake;
        }

        const nextSnake = ateFood
          ? [nextHead, ...currentSnake]
          : [nextHead, ...currentSnake.slice(0, -1)];

        if (ateFood) {
          const nextFood = createFood(nextSnake);
          setFood(nextFood);
          if (nextFood === null) setStatus("won");
        }

        return nextSnake;
      });
    }, speed);

    return () => window.clearInterval(timer);
  }, [food, speed, status]);

  useEffect(() => {
    if (score <= bestScore) return;
    setBestScore(score);
    try {
      window.localStorage.setItem(BEST_SCORE_KEY, String(score));
    } catch {
      // A private browsing policy should not prevent the game from running.
    }
  }, [bestScore, score]);

  const snakeCells = useMemo(
    () => new Map(snake.map((cell, index) => [cellKey(cell), index])),
    [snake],
  );

  const statusCopy =
    status === "lost"
      ? { title: "Game over", action: "Try again" }
      : status === "won"
        ? { title: "Perfect game", action: "Play again" }
        : status === "paused"
          ? { title: "Paused", action: "Resume" }
          : { title: "Ready?", action: "Start game" };

  return (
    <main className="snake-page">
      <section className="snake-shell" aria-labelledby="snake-title">
        <header className="snake-header">
          <div>
            <span className="snake-eyebrow">Experimental module</span>
            <h1 id="snake-title">Snake</h1>
          </div>
          <div className="snake-scores" aria-live="polite">
            <div>
              <span>Score</span>
              <strong>{score.toString().padStart(2, "0")}</strong>
            </div>
            <div>
              <span>Best</span>
              <strong>{bestScore.toString().padStart(2, "0")}</strong>
            </div>
          </div>
        </header>

        <div
          className="snake-board"
          role="application"
          aria-label={`Snake game board. Score ${score}.`}
        >
          {Array.from({ length: BOARD_SIZE * BOARD_SIZE }, (_, index) => {
            const cell = { x: index % BOARD_SIZE, y: Math.floor(index / BOARD_SIZE) };
            const snakeIndex = snakeCells.get(cellKey(cell));
            const isFood = food !== null && isSameCell(cell, food);
            const classNames = [
              "snake-cell",
              snakeIndex !== undefined ? "snake-cell--body" : "",
              snakeIndex === 0 ? "snake-cell--head" : "",
              isFood ? "snake-cell--food" : "",
            ]
              .filter(Boolean)
              .join(" ");

            return <span className={classNames} key={index} />;
          })}

          {status !== "running" ? (
            <div className="snake-overlay">
              <div className="snake-overlay-card">
                <strong>{statusCopy.title}</strong>
                {status === "lost" ? <span>You scored {score}</span> : null}
                <button type="button" onClick={toggleGame}>
                  {statusCopy.action}
                </button>
              </div>
            </div>
          ) : null}
        </div>

        <footer className="snake-footer">
          <p>
            <span className="snake-key">WASD</span> or arrow keys to steer ·{" "}
            <span className="snake-key">Space</span> to pause
          </p>
          <div className="snake-controls" aria-label="Snake direction controls">
            <button type="button" onClick={() => changeDirection(DIRECTIONS.up)} aria-label="Move up">↑</button>
            <button type="button" onClick={() => changeDirection(DIRECTIONS.left)} aria-label="Move left">←</button>
            <button type="button" onClick={() => changeDirection(DIRECTIONS.down)} aria-label="Move down">↓</button>
            <button type="button" onClick={() => changeDirection(DIRECTIONS.right)} aria-label="Move right">→</button>
          </div>
        </footer>
      </section>
    </main>
  );
}
