import { createFileRoute } from "@tanstack/react-router";
import * as stylex from "@stylexjs/stylex";
import { toast } from "sonner";
import {
  Button,
  Card,
  CardContent,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Input,
  Checkbox,
  Separator,
  Skeleton,
} from "@monorepo-template/web-ui";
import { tokens } from "@monorepo-template/tokens/tokens.stylex";
import { Plus, Trash2, ChevronLeft, ChevronRight } from "lucide-react";
import { Fragment, useState } from "react";
import {
  useTodos,
  todosQueryOptions,
  useCreateTodo,
  useUpdateTodo,
  useDeleteTodo,
} from "@/hooks/use-todos";

const DEFAULT_PAGE_SIZE = 5;

const styles = stylex.create({
  page: {
    marginInline: "auto",
    maxWidth: "720px",
    paddingInline: tokens.space4,
    paddingBlock: tokens.space8,
    display: "flex",
    flexDirection: "column",
    gap: tokens.space4,
  },
  title: {
    fontSize: tokens.fontSizeDisplay,
    lineHeight: tokens.lineHeightDisplay,
    fontWeight: tokens.fontWeightSemibold,
    color: "var(--foreground)",
    margin: 0,
  },
  addRow: {
    padding: tokens.space4,
  },
  addForm: {
    display: "flex",
    gap: tokens.space3,
  },
  flexGrow: {
    flexGrow: 1,
  },
  stack: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.space4,
    padding: tokens.space4,
  },
  skeletonRow: {
    display: "flex",
    alignItems: "center",
    gap: tokens.space3,
  },
  skeletonLine: {
    flexGrow: 1,
    height: tokens.space5,
    borderRadius: tokens.radiusControl,
  },
  skeletonBox: {
    width: "20px",
    height: "20px",
    borderRadius: tokens.radiusControl,
  },
  stateMessage: {
    padding: tokens.space8,
    textAlign: "center",
  },
  errorText: {
    margin: 0,
    color: "var(--destructive)",
  },
  listContent: {
    padding: 0,
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: tokens.space3,
    paddingBlock: tokens.space3,
    paddingInline: tokens.space4,
  },
  rowTitle: {
    flexGrow: 1,
    fontSize: tokens.fontSizeBody,
    color: "var(--foreground)",
  },
  rowTitleDone: {
    textDecoration: "line-through",
    color: "var(--muted-foreground)",
  },
  pagination: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: tokens.space3,
  },
  mutedText: {
    margin: 0,
    fontSize: tokens.fontSizeBodySm,
    color: "var(--muted-foreground)",
  },
  actions: {
    display: "flex",
    gap: tokens.space2,
  },
});

export const Route = createFileRoute("/_authenticated/todos/")({
  loader: ({ context }) =>
    context.queryClient.ensureQueryData(todosQueryOptions({ page: 1, limit: DEFAULT_PAGE_SIZE })),
  component: TodosPage,
});

function TodosPage() {
  const [pagination, setPagination] = useState({ pageIndex: 0, pageSize: DEFAULT_PAGE_SIZE });
  const page = pagination.pageIndex + 1;

  const {
    data: todosResponse,
    isPending,
    isPlaceholderData,
    error,
  } = useTodos({
    page,
    limit: pagination.pageSize,
  });
  const createTodo = useCreateTodo();
  const updateTodo = useUpdateTodo();
  const deleteTodo = useDeleteTodo();
  const [newTitle, setNewTitle] = useState("");

  const todos = todosResponse?.data ?? [];
  const paginationMeta = todosResponse?.meta?.pagination;
  const totalPages = paginationMeta?.totalPages ?? 1;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;

    createTodo.mutate(newTitle.trim(), {
      onSuccess: () => {
        setNewTitle("");
        toast.success("Todo created");
      },
      onError: () => {
        toast.error("Failed to create todo");
      },
    });
  };

  const handleToggle = (id: string, completed: boolean) => {
    updateTodo.mutate(
      { id, completed: !completed },
      {
        onError: () => {
          toast.error("Failed to update todo");
        },
      },
    );
  };

  const handleDelete = (id: string) => {
    deleteTodo.mutate(id, {
      onSuccess: () => {
        toast.success("Todo deleted");
      },
      onError: () => {
        toast.error("Failed to delete todo");
      },
    });
  };

  return (
    <div {...stylex.props(styles.page)}>
      <h1 {...stylex.props(styles.title)}>Todos</h1>

      <Card>
        <CardContent style={styles.addRow}>
          <form onSubmit={handleCreate} {...stylex.props(styles.addForm)}>
            <Input
              placeholder="What needs to be done?"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              style={styles.flexGrow}
            />
            <Button type="submit" disabled={createTodo.isPending || !newTitle.trim()}>
              <Plus />
              Add
            </Button>
          </form>
        </CardContent>
      </Card>

      {isPending ? (
        <Card>
          <CardContent style={styles.stack}>
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={`skeleton-${i}`} {...stylex.props(styles.skeletonRow)}>
                <Skeleton style={styles.skeletonBox} />
                <Skeleton style={styles.skeletonLine} />
              </div>
            ))}
          </CardContent>
        </Card>
      ) : error ? (
        <Card>
          <CardContent style={styles.stateMessage}>
            <p {...stylex.props(styles.errorText)}>Failed to load todos</p>
          </CardContent>
        </Card>
      ) : todos.length === 0 ? (
        <Card>
          <CardContent>
            <Empty>
              <EmptyHeader>
                <EmptyTitle>No todos yet</EmptyTitle>
                <EmptyDescription>Create one above to get started.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent style={styles.listContent}>
            {todos.map((todo, index) => (
              <Fragment key={todo.id}>
                {index > 0 && <Separator />}
                <div {...stylex.props(styles.row)}>
                  <Checkbox
                    checked={todo.completed}
                    onCheckedChange={() => handleToggle(todo.id, todo.completed)}
                  />
                  <span {...stylex.props(styles.rowTitle, todo.completed && styles.rowTitleDone)}>
                    {todo.title}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => handleDelete(todo.id)}
                    disabled={deleteTodo.isPending}
                    aria-label={`Delete ${todo.title}`}
                  >
                    <Trash2 />
                  </Button>
                </div>
              </Fragment>
            ))}
          </CardContent>
        </Card>
      )}

      {totalPages > 1 && (
        <div {...stylex.props(styles.pagination)}>
          <p {...stylex.props(styles.mutedText)}>
            Page {page} of {totalPages} ({paginationMeta?.total ?? 0} total)
          </p>
          <div {...stylex.props(styles.actions)}>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPagination((prev) => ({ ...prev, pageIndex: prev.pageIndex - 1 }))}
              disabled={pagination.pageIndex === 0}
            >
              <ChevronLeft />
              Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPagination((prev) => ({ ...prev, pageIndex: prev.pageIndex + 1 }))}
              disabled={page >= totalPages || isPlaceholderData}
            >
              Next
              <ChevronRight />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
