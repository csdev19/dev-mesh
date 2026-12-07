import type { ITodoRepository } from "@dev-mesh/domain/repositories";
import type { CreateTodo, TodoBase } from "@dev-mesh/domain/schemas";

export async function createTodo(
  repository: ITodoRepository,
  data: CreateTodo,
  userId: string,
): Promise<TodoBase> {
  return repository.create({ ...data, userId });
}
