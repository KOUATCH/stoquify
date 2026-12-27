-- Commit the enum label before the following migration uses it in a constraint.
ALTER TYPE "SerialStatus" ADD VALUE 'IN_TRANSIT';
