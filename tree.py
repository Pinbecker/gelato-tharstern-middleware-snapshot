import os

EXCLUDE_DIRS = {".git", "node_modules"}

def print_tree(start_path, prefix=""):
    entries = sorted(os.listdir(start_path))
    
    # filter excluded directories
    entries = [e for e in entries if e not in EXCLUDE_DIRS]

    for i, entry in enumerate(entries):
        path = os.path.join(start_path, entry)
        connector = "└── " if i == len(entries) - 1 else "├── "
        print(prefix + connector + entry)

        if os.path.isdir(path):
            extension = "    " if i == len(entries) - 1 else "│   "
            print_tree(path, prefix + extension)

if __name__ == "__main__":
    root = "."
    print(os.path.abspath(root))
    print_tree(root)