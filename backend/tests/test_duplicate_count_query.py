"""The duplicate check groups every column and counts groups seen more than once. Its subquery must not select the
table's columns next to its own counter: a table or view with its own CNT column made SQL Server fail with
"The column 'cnt' was specified multiple times" (seen on vw_CountryEstimateAvgWaitingSpan in LIFT)."""
import re
from pathlib import Path

DQ = Path(__file__).resolve().parents[2] / "DQ_IT_Validation"
SCRIPTS = ["Src_to_Trgt_Validation_Script.py", "snowflake_comparison.py",
           "Orchestration/Source_Validation_Script.py", "Orchestration/Target_Validation_Script.py"]


def test_duplicate_subqueries_select_no_table_columns():
    for name in SCRIPTS:
        text = (DQ / name).read_text(encoding="utf-8")
        assert not re.search(r"SELECT \{col_list\},\s*COUNT\(\*\)", text), f"{name}: duplicate subquery selects table columns"
        assert "SELECT 1 AS dup_group" in text, f"{name}: duplicate check not found"
