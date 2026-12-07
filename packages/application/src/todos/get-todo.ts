import type { ITodoRepository } from "@dev-mesh/domain/repositories";
import type { TodoBase } from "@dev-mesh/domain/schemas";

export async function getTodo(
  repository: ITodoRepository,
  id: string,
  userId: string,
): Promise<TodoBase | null> {
  return repository.findById(id, userId);
}
